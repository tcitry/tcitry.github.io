import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import ts from 'typescript';

const source = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source('worker/lib/outbox.ts'), {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
});
const { prepareOutbox, dispatchOutbox, consumeOutbox, reviewOutbox } =
  await import('data:text/javascript;base64,' + Buffer.from(outputText).toString('base64'));

const event = { key: 'reply:10', kind: 'reply', resourceId: 'notice-10' };
const operator = { actorId: 'reviewer-1', canReviewOutbox: true, expiresAt: 90_000_000 };

// Execute the actual prepared SQL with SQLite. Only batch() owns a transaction,
// mirroring D1 rollback and the fact that zero matching rows is not an error.
function fixture(t) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  sql.exec(source('migrations/0004_outbox.sql'));
  const db = {
    prepare(query) {
      const stmt = sql.prepare(query);
      return { bind(...values) {
        const execute = () => ({
          results: stmt.all(...values),
          meta: { changes: sql.prepare('SELECT changes() AS n').get().n },
        });
        return { execute, run: async () => execute(), all: async () => execute(),
          first: async () => execute().results[0] ?? null };
      } };
    },
    async batch(statements) {
      sql.exec('BEGIN');
      try {
        const results = statements.map(stmt => stmt.execute());
        sql.exec('COMMIT');
        return results;
      } catch (error) {
        sql.exec('ROLLBACK');
        throw error;
      }
    },
  };
  const messages = [];
  const queue = { async send(message) { messages.push(message); } };
  const time = { ms: 1_000 };
  const options = { enabled: true, now: () => time.ms };
  const row = (key = event.key) => sql.prepare('SELECT * FROM outbox WHERE event_key=?').get(key);
  const add = (data = event) => prepareOutbox(db, data, time.ms).run();
  const dispatch = (target = queue) => dispatchOutbox(db, target, options);
  const consume = (deliver, message = messages.at(-1)) => consumeOutbox(db, message, deliver, options);
  const review = (action, message = messages.at(-1)) =>
    reviewOutbox(db, { ...message, evidenceId: 'case-12', action }, operator, time.ms);
  return { sql, db, row, add, dispatch, consume, review, messages, options, queue, time };
}

test('outbox and business writes commit together, conflicting retries abort the entire batch', async t => {
  const { sql, db, row, add, dispatch, consume, time } = fixture(t);
  sql.exec('CREATE TABLE comments (id INTEGER PRIMARY KEY)');
  const insert = id => db.prepare('INSERT INTO comments VALUES (?)').bind(id);
  const original = prepareOutbox(db, event, time.ms);
  await db.batch([insert(1), original]);
  await assert.rejects(db.batch([prepareOutbox(db, { ...event, key: 'reply:11' }), insert(1)]), /UNIQUE/);
  assert.equal(row('reply:11'), undefined);
  await dispatch();
  await consume(async () => 'accepted');
  const accepted = row();
  for (const diff of [{ resourceId: 'other' }, { kind: 'cleanup' }, { revision: '2' }, { notBefore: 50 }]) {
    await assert.rejects(db.batch([insert(2), prepareOutbox(db, { ...event, ...diff })]), /OUTBOX_KEY_CONFLICT/);
  }
  assert.equal(sql.prepare('SELECT count(*) AS n FROM comments').get().n, 1);
  assert.throws(() => sql.exec("UPDATE outbox SET revision='3'"), /OUTBOX_IMMUTABLE/);
  time.ms += 500;
  assert.equal((await add()).meta.changes, 0);
  assert.deepEqual(row(), accepted);
});

test('disabled by default, bounded scans respect deadlines, duplicate delivery acquires once', async t => {
  const { db, row, add, dispatch, consume, messages, options, queue, time } = fixture(t);
  assert.throws(() => prepareOutbox(db, { ...event, key: 'https://invalid.example/?token=example' }));
  assert.throws(() => prepareOutbox(db, { ...event, body: 'unsupported' }));
  await add({ ...event, notBefore: time.ms + 100 });
  assert.equal((await dispatch()).sent, 0);
  await add({ ...event, key: 'reply:11' });
  await add({ ...event, key: 'reply:12' });
  assert.equal((await dispatchOutbox(db, queue)).sent, 0);
  await assert.rejects(dispatchOutbox(db, queue, { ...options, limit: 1000 }));
  assert.equal((await dispatchOutbox(db, queue, { ...options, limit: 1 })).sent, 1);
  time.ms += 100;
  await Promise.all([dispatch(), dispatch()]);
  assert.equal(messages.length, 3);
  const message = messages.find(item => item.id === row().id);
  assert.deepEqual(message, { id: row().id, generation: 0 });
  let calls = 0;
  const deliver = async job => {
    calls++;
    assert.equal(job.key, event.key);
    assert.equal(job.resourceId, event.resourceId);
    return 'accepted';
  };
  assert.equal(await consumeOutbox(db, message, deliver), 'paused');
  await assert.rejects(consume(deliver, { ...message, payload: 'unsupported' }), /INVALID_OUTBOX_INPUT/);
  const tasks = Array.from({ length: 20 }, () => consume(deliver, message));
  const results = await Promise.all(tasks);
  assert.equal(calls, 1);
  assert.equal(results.filter(result => result === 'ignored').length, 19);
  assert.equal(row().status, 'accepted');
  assert.equal(await consume(deliver, message), 'ignored');
  assert.equal(await consume(async () => 'skipped', messages[0]), 'skipped');
  assert.equal(calls, 1);
});

test('recovers queue outage and lost messages, late producer failures cannot revert a completed delivery', async t => {
  const { row, add, dispatch, consume, messages, time } = fixture(t);
  await add();
  assert.equal((await dispatch({ send: async () => { throw new Error('offline'); } })).failed, 1);
  assert.equal(row().status, 'ready');
  assert.equal((await dispatch()).sent, 0);
  time.ms = row().next_at;
  assert.equal((await dispatch()).sent, 1);
  time.ms = row().next_at;
  assert.equal((await dispatch()).sent, 1);
  assert.deepEqual(messages[0], messages[1]);
  time.ms = row().next_at;
  await dispatch({ async send(message) {
    await consume(async () => 'accepted', message);
    throw new Error('lost queue acknowledgement');
  } });
  assert.equal(row().status, 'accepted');
  assert.equal(await consume(async () => 'retryable'), 'ignored');
});

test('explicit non-delivery retries are bounded, dead events need a fresh audited generation', async t => {
  const { row, add, dispatch, consume, messages, time, review, sql } = fixture(t);
  await add();
  for (let i = 0; i < 5; i++) {
    time.ms = row().next_at;
    await dispatch();
    if (i > 0) assert.equal(await consume(async () => 'accepted', messages[i-1]), 'ignored');
    assert.equal(await consume(async () => 'retryable'), i === 4 ? 'dead' : 'ready');
  }
  const old = messages.at(-1);
  assert.equal(row().delivery_attempts, 5);
  assert.equal((await dispatch()).sent, 0);
  assert.equal(await review('replay'), true);
  assert.equal(await review('replay'), false);
  await dispatch();
  assert.equal(await consume(async () => 'accepted', old), 'ignored');
  assert.equal(await consume(async () => 'rejected'), 'dead');
  assert.equal(await review('replay', old), false);
  assert.equal(sql.prepare('SELECT delivery_attempts FROM outbox_reviews').get().delivery_attempts, 5);
});

test('queue failures stop after the dispatch budget, an aborted review leaves no audit record', async t => {
  const { row, add, dispatch, time, review, sql } = fixture(t);
  await add();
  const unavailable = { async send() { throw new Error('offline'); } };
  for (let i = 0; i < 6; i++) {
    time.ms = row().next_at;
    await dispatch(unavailable);
  }
  assert.equal(row().status, 'dead');
  assert.equal(row().delivery_attempts, 0);
  const message = { id: row().id, generation: row().generation };
  sql.exec("CREATE TRIGGER fail_review BEFORE UPDATE ON outbox BEGIN SELECT RAISE(ABORT, 'reject review'); END;");
  await assert.rejects(review('replay', message), /reject review/);
  assert.equal(sql.prepare('SELECT count(*) AS n FROM outbox_reviews').get().n, 0);
  assert.equal(row().status, 'dead');
});

test('uncertain provider result is quarantined until reconciliation, no automatic or direct manual replay', async t => {
  const { row, add, db, dispatch, consume, messages, time, review } = fixture(t);
  await add();
  await dispatch();
  const original = messages[0];
  assert.equal(await consume(async () => { throw new Error('provider accepted before timeout'); }), 'unknown');
  time.ms += 86_400_000;
  assert.equal((await dispatch()).sent, 0);
  assert.equal(await consume(async () => 'accepted'), 'ignored');
  assert.equal(await review('replay'), false);
  const decision = { ...original, action: 'confirm-rejected', evidenceId: 'case-1' };
  for (const bad of [null, { ...operator, canReviewOutbox: false }, { ...operator, expiresAt: time.ms }]) {
    await assert.rejects(reviewOutbox(db, decision, bad, time.ms), /OUTBOX_REVIEW_FORBIDDEN/);
  }
  await assert.rejects(reviewOutbox(db, { ...decision, actorId: 'spoofed' }, operator, time.ms), /INVALID_OUTBOX_INPUT/);
  await assert.rejects(reviewOutbox(db, { ...decision, evidenceId: '' }, operator, time.ms), /INVALID_OUTBOX_INPUT/);
  assert.equal(await review('confirm-rejected'), true);
  assert.equal(row().status, 'dead');
  assert.equal(await review('replay'), true);
  await dispatch();
  assert.equal(await consume(async () => 'rejected', original), 'ignored');
  assert.equal(await consume(async () => 'unknown'), 'unknown');
  assert.equal(await review('confirm-accepted'), true);
  assert.equal(await review('replay'), false);
  assert.equal(row().status, 'accepted');
});

test('expired leases and a crash after provider acceptance never trigger a second delivery', async t => {
  const { sql, row, add, dispatch, consume, time } = fixture(t);
  await add();
  await dispatch();
  assert.equal(await consume(async () => {
    time.ms = row().next_at;
    assert.equal((await dispatch()).unknown, 1);
    return 'accepted';
  }), 'ignored');
  assert.equal(row().status, 'unknown');
  await add({ ...event, key: 'reply:11' });
  await dispatch();
  sql.exec("CREATE TRIGGER fail_settle BEFORE UPDATE ON outbox WHEN NEW.status='accepted' BEGIN SELECT RAISE(ABORT, 'lost result'); END;");
  await assert.rejects(consume(async () => 'accepted'), /lost result/);
  assert.equal(row('reply:11').status, 'inflight');
  assert.equal(await consume(async () => 'accepted'), 'ignored');
  time.ms = row('reply:11').next_at;
  assert.equal((await dispatch()).unknown, 1);
  assert.equal(row('reply:11').status, 'unknown');
});
