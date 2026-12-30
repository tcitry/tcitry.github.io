import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { restoreApplication } from '../scripts/snapshot/restore.mjs';

const migrations = new URL('../migrations/', import.meta.url);
const names = readdirSync(migrations).filter(name => /^000[1-6]_.*\.sql$/.test(name)).sort();
const verify = { verifyOnly: true };
const emailKey = 'ab'.repeat(32);

function fixture(t, stage = 'dev', history = false) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  sql.exec('PRAGMA foreign_keys=ON');
  if (history) sql.exec('CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)');
  for (const name of names) {
    sql.exec(readFileSync(new URL(name, migrations), 'utf8'));
    if (history) sql.prepare('INSERT INTO d1_migrations (name) VALUES (?)').run(name);
  }
  if (stage) sql.prepare('INSERT INTO backend_environment VALUES (1,?)').run(stage);
  const state = { batches: 0, reads: [] };
  const db = {
    prepare(query) {
      const stmt = sql.prepare(query);
      function bind(...values) {
        return {
          run: () => ({ meta: stmt.run(...values) }),
          all: () => {
            const results = stmt.all(...values);
            if (query.startsWith('SELECT * FROM "')) state.reads.push({ query, count: results.length });
            return { results };
          },
          first: () => stmt.get(...values) ?? null,
        };
      }
      return { ...bind(), bind };
    },
    async batch(statements) {
      state.batches++;
      assert.ok(statements.length <= 100);
      state.beforeBatch?.();
      sql.exec('BEGIN');
      try {
        const result = statements.map(s => s.run());
        sql.exec('COMMIT');
        return result;
      } catch (error) {
        sql.exec('ROLLBACK');
        throw error;
      }
    },
  };
  const count = table => sql.prepare('SELECT count(*) AS n FROM ' + table).get().n;
  return { db, sql, state, count };
}

function emailFixture(t) {
  const target = fixture(t, 'dev', true);
  for (const name of ['0007_attachment_lifecycle.sql', '0008_social.sql', '0009_email.sql']) {
    target.sql.exec(readFileSync(new URL(name, migrations), 'utf8'));
    target.sql.prepare('INSERT INTO d1_migrations (name) VALUES (?)').run(name);
  }
  return target;
}

const snapshot = (...entries) => ({ batch: 's0', version: 1, sourceHash: 'd'.repeat(64), entries });
const entry = (table, id, fields) => ({
  key: JSON.stringify(['root', table, id]),
  body: JSON.stringify({ _id: id, _creationTime: 1700000000123.875, ...fields }),
});
const page = { owner: 'reader', pathname: '/fixture/', title: "Title ' and ?", updatedAt: 123 };
const bookmark = entry('bookmarks', 'same', page);
const comment = { owner: 'reader', pathname: '/fixture/', authorName: 'Author', body: 'Reply', createdAt: 1 };
const removed = { ...comment, body: '', authorName: '', imageIds: [], likeCount: 0, deletedAt: 10 };
const conversation = { owner: 'reader', threadId: 'thread', title: '', createdAt: 1, updatedAt: 2, activeRunId: 'run' };
const run = { conversationId: 'chat', owner: 'reader', requestId: 'request', promptMessageId: 'prompt',
  promptOrder: 0, sources: [], status: 'running', createdAt: 1, deadlineAt: 2 };
const gif = Buffer.from('R0lGODlhAgACAIAAAExpcTFRYSH5BAUAAAAALAAAAAACAAIAAAICjFMAOw==', 'base64');
const image = entry('commentImages', 'pic', { owner: 'reader', storageId: 'file', purpose: 'comment',
  commentId: 'child', contentType: 'image/gif', size: gif.length, createdAt: 5 });
const attachment = {
  object_key: 'snapshot/s0/' + createHash('sha256').update('["root","file"]').digest('hex'),
  sha256: createHash('sha256').update(gif).digest('hex'),
};
const attachments = new Map([['file', attachment]]);

test('all 19 tables round-trip together, restoring replies before sealing and runs before active pointers', async t => {
  const { db, sql, state, count } = emailFixture(t);
  const options = { emailKey, objects: [{ key: attachment.object_key.split('/').at(-1),
    digest: attachment.sha256, body: gif.toString('base64') }] };
  const data = snapshot(
    { key: '["root","_schema","comments"]', body: 'ZmFrZQ==' },
    { key: '["root","_tables","comments"]', body: '10000' },
    entry('_storage', 'file', { size: gif.length, sha256: Buffer.from(attachment.sha256, 'hex').toString('base64') }),
    { key: '["agent","threads","thread"]', body: '{}' },
    { key: '["rateLimiter","rateLimits","same"]', body: '{}' },
    entry('assistantRuns', 'run', run), entry('assistantConversations', 'chat', conversation),
    image,
    entry('comments', 'child', { ...comment, parentId: 'parent', imageIds: ['pic'], likeCount: 1 }),
    entry('comments', 'parent', { ...removed, parentId: 'grandparent' }),
    entry('comments', 'grandparent', removed),
    entry('commentLikes', 'like', { commentId: 'child', owner: 'reader' }),
    entry('commentStats', 'stats', { pathname: page.pathname, commentCount: 1, likeCount: 1 }),
    entry('articleLikes', 'heart', { pathname: page.pathname, owner: 'reader' }),
    entry('consultationMessages', 'message', { threadId: 'question', sender: 'member', senderIdentity: 'reader',
      content: 'synthetic', createdAt: 1, requestId: 'm' }),
    entry('consultationThreads', 'question', { owner: 'reader', title: 'Test', status: 'waiting', createdAt: 1,
      updatedAt: 2, requestId: 't' }),
    entry('emailPreferences', 'prefs', { owner: 'reader', enabled: true, commentReply: true, likes: false,
      newComment: false, newsletter: false, unsubscribeToken: 'synthetic', updatedAt: 1, resendContactId: 'legacy' }),
    entry('notifications', 'notice', { recipient: 'reader', kind: 'new_comment', createdAt: 1, commentId: 'missing' }),
    entry('emailSendLog', 'log', { recipient: 'reader', email: 'synthetic@example.invalid', status: 'queued', createdAt: 2 }),
    entry('emailThreadThrottle', 'throttle', { recipient: 'reader', threadKey: 'key', lastSentAt: 1 }),
    entry('indexNow', 'checkpoint', { host: 'example.invalid', key: 'fixture',
      snapshot: JSON.stringify([['/test/', 'a'.repeat(64)]]), lease: '', expires: 0, status: 'done', count: 1, updatedAt: 1 }),
    bookmark, entry('readingMarks', 'same', { ...page, status: 'read' }),
    entry('readingProgress', 'same', { ...page, progress: 0.375 }),
    entry('privateNotes', 'same', { ...page, note: '长'.repeat(50000) }),
    entry('textAnnotations', 'same', { ...page, type: 'underline', quote: 'test', prefix: '', suffix: '', createdAt: 1 }),
  );
  const summary = { rows: 21, tables: 19 };
  assert.deepEqual(await restoreApplication(db, data, options), summary);
  assert.equal(count('outbox') + count('operation_receipts') + count('rate_limit_charges'), 0);
  assert.equal(sql.prepare('SELECT count(*) AS n FROM comments WHERE deleted_at=10').get().n, 2);
  assert.equal(sql.prepare('SELECT active_run_id FROM assistant_conversations').get().active_run_id, 'run');
  assert.equal(sql.prepare('SELECT creation_time FROM bookmarks').get().creation_time, 1700000000123.875);
  sql.exec('PRAGMA query_only=ON');
  assert.deepEqual(await restoreApplication(db, data, { ...verify, ...options }), summary);
  await assert.rejects(restoreApplication(db, data, options), /SNAPSHOT_RESTORE_NOT_ISOLATED/);
  assert.equal(state.batches, 1);
});

test('reject an unexpected environment, schema, migration, outbox or existing business state before writing', async t => {
  for (const stage of ['production', 'preview', '']) {
    const { db, state } = fixture(t, stage);
    await assert.rejects(restoreApplication(db, snapshot(bookmark)), /SNAPSHOT_RESTORE_NOT_ISOLATED/);
    assert.equal(state.batches, 0);
  }
  for (const change of [
    'CREATE TABLE unknown (id TEXT)', 'DROP TRIGGER comments_reply_guard',
    "UPDATE d1_migrations SET name='wrong' WHERE id=1", 'PRAGMA foreign_keys=OFF',
    "UPDATE rate_limit_policies SET capacity=100 WHERE name='likes'",
    "INSERT INTO legacy_identities VALUES ('fixture','unresolved')",
    "INSERT INTO private_notes VALUES('fixture',1,'member','/test/','title',1,'note')",
    "INSERT INTO outbox (id,event_key,kind,resource_id,revision,not_before,created_at,updated_at,next_at) VALUES ('id','key','fixture','r','1',0,0,0,0)",
  ]) {
    const { db, sql, state } = fixture(t, 'dev', true);
    sql.exec(change);
    await assert.rejects(restoreApplication(db, snapshot(bookmark)), /SNAPSHOT_RESTORE_/);
    assert.equal(state.batches, 0);
  }
});

test('inside-batch isolation and late foreign key or uniqueness failures leave no partial writes', async t => {
  const { db, sql, state, count } = fixture(t);
  await assert.rejects(restoreApplication(db, snapshot(bookmark,
    entry('commentLikes', 'like', { owner: 'reader', commentId: 'orphan' }))), /SNAPSHOT_RESTORE_FAILED/);
  assert.equal(count('bookmarks'), 0);
  await assert.rejects(restoreApplication(db, snapshot(bookmark, entry('bookmarks', 'another', page))),
    error => error.message === 'SNAPSHOT_RESTORE_FAILED' && !error.cause);
  assert.equal(count('bookmarks'), 0);
  state.beforeBatch = () => sql.exec("INSERT INTO legacy_identities VALUES('raced','unresolved')");
  await assert.rejects(restoreApplication(db, snapshot(bookmark)), /SNAPSHOT_RESTORE_FAILED/);
  assert.equal(count('legacy_identities'), 1);
  assert.equal(count('bookmarks'), 0);
});

test('verify-only compares all IDs, all fields, all tables and outbox without changing rows', async t => {
  const { db, sql, state } = fixture(t);
  await assert.rejects(restoreApplication(db, snapshot(bookmark), verify), /SNAPSHOT_RESTORE_MISMATCH/);
  assert.equal(state.batches, 0);
  await restoreApplication(db, snapshot(bookmark));
  for (const damage of [
    "UPDATE bookmarks SET id='changed'", "UPDATE bookmarks SET title='edited'", 'DELETE FROM bookmarks',
    "INSERT INTO private_notes VALUES('extra',1,'reader','/test/','title',1,'note')",
    "INSERT INTO outbox (id,event_key,kind,resource_id,revision,not_before,created_at,updated_at,next_at) VALUES ('id','key','fixture','r','1',0,0,0,0)",
  ]) {
    sql.exec('BEGIN');
    sql.exec(damage);
    await assert.rejects(restoreApplication(db, snapshot(bookmark), verify), /SNAPSHOT_RESTORE_(MISMATCH|NOT_ISOLATED)/);
    sql.exec('ROLLBACK');
  }
  assert.equal(state.batches, 1);
});

test('reject unsafe JSON, wrong or duplicate IDs, graph errors, absent object metadata and oversized rows', async t => {
  const { db, state } = fixture(t);
  const corrupt = value => ({ ...bookmark, body: bookmark.body.replace('"updatedAt":123', '"updatedAt":' + value) });
  for (const data of [
    snapshot(corrupt('9007199254740993')), snapshot(corrupt('123.00000000000000001')),
    snapshot(corrupt('123,"updatedAt":124')), snapshot(corrupt('-0.0')),
    snapshot({ ...bookmark, key: '["root","bookmarks","other"]' }), snapshot(bookmark, bookmark),
    snapshot(entry('comments', 'a', { ...comment, parentId: 'b' }), entry('comments', 'b', { ...comment, parentId: 'a' })),
    snapshot(entry('comments', 'a', { ...removed, body: 'private-removed-text' })),
    snapshot(entry('comments', 'a', { ...comment, likeCount: 1 })),
    snapshot(entry('comments', 'a', { ...comment, imageIds: ['missing'] })),
    snapshot(entry('commentStats', 'stats', { pathname: page.pathname, commentCount: 1, likeCount: 0 })),
    snapshot(entry('assistantConversations', 'chat', conversation), entry('assistantRuns', 'run', { ...run, status: 'completed' })),
    snapshot(image), snapshot(entry('privateNotes', 'same', { ...page, note: 'a'.repeat(1_900_001) })),
  ]) await assert.rejects(restoreApplication(db, data), /SNAPSHOT_RESTORE_/);
  await assert.rejects(restoreApplication(db, snapshot(image, entry('comments', 'child', comment)),
    { attachments }), /SNAPSHOT_RESTORE_IMAGE_BINDING/);
  await assert.rejects(restoreApplication(db, snapshot(image), {
    attachments: new Map([['file', { ...attachment, object_key: attachment.object_key.replace('/s0/', '/s1/') }]]),
  }), /SNAPSHOT_RESTORE_ATTACHMENT/);
  await assert.rejects(restoreApplication(db, snapshot(bookmark), {verifyOnly: 'false'}), /SNAPSHOT_RESTORE_INPUT/);
  assert.equal(state.batches, 0);
});

const many = n => Array.from({length: n}, (_, i) =>
  entry('bookmarks', 'item-' + i, { ...page, pathname: '/item-' + i + '/' }));
const checkpoint = { checkpoint: true };

function stopBefore(state, number) {
  state.beforeBatch = () => {
    if (state.batches === number) throw Error('simulated interruption with private details');
  };
}

test('protected email restore resumes across fresh nonces and rejects a wrong key before writing', async t => {
  const data = snapshot(...Array.from({ length: 110 }, (_, i) => entry('emailPreferences', 'p-' + i, {
    owner: 'reader-' + i, enabled: true, commentReply: false, likes: true, newsletter: false,
    newComment: false, unsubscribeToken: 'mock-unsubscribe-' + i, updatedAt: 1,
  })));
  const options = { ...checkpoint, objects: [], emailKey };
  const { db, state, sql, count } = emailFixture(t);
  const tokens = db => db.prepare('SELECT unsubscribe_token FROM email_preferences ORDER BY id').all()
    .results.map(row => row.unsubscribe_token);
  await assert.rejects(restoreApplication(fixture(t).db, data), /EMAIL_SCHEMA/);
  await assert.rejects(restoreApplication(db, data, { objects: [] }), /EMAIL_KEY/);
  assert.equal(state.batches, 0);
  stopBefore(state, 3);
  await assert.rejects(restoreApplication(db, data, options), /RESTORE_FAILED/);
  const committed = tokens(db);
  assert.equal(committed.length, 96);
  const wrong = { ...options, emailKey: 'cd'.repeat(32) };
  await assert.rejects(restoreApplication(db, data, wrong), error =>
    error.message === 'SNAPSHOT_RESTORE_FAILED' && !error.cause && !error.stack.includes('mock-unsubscribe'));
  assert.equal(state.batches, 3);
  data.entries.reverse();
  const expected = { rows: 110, tables: 19 };
  assert.deepEqual(await restoreApplication(db, data, options), expected);
  const restored = tokens(db);
  assert.equal(restored.length, expected.rows);
  assert.deepEqual(restored.slice(0, committed.length), committed);
  assert.ok(restored.every(value => /^v1\.[a-f0-9]{64}\.[a-f0-9]{24}\.[a-f0-9]+$/.test(value)));
  assert.equal(count('email_runtime') + count('email_reply_versions') + count('outbox'), 0);
  assert.ok(!JSON.stringify(sql.prepare('SELECT * FROM email_preferences').all()).includes('mock-unsubscribe'));
  const copy = emailFixture(t);
  await restoreApplication(copy.db, data, options);
  const [second] = tokens(copy.db);
  assert.equal(second.split('.')[1], restored[0].split('.')[1]);
  assert.notEqual(second.split('.')[2], restored[0].split('.')[2]);
  sql.exec('PRAGMA query_only=ON');
  await assert.rejects(restoreApplication(db, data, { ...wrong, ...verify }), /RESTORE_FAILED/);
  assert.deepEqual(await restoreApplication(db, data, { ...options, ...verify }), expected);
  assert.equal(state.batches, 4);
});

test('the seventh migration checkpoints every source namespace and verifies all metadata on resume', async t => {
  const { db, sql, state, count } = fixture(t, 'dev', true);
  const migration = '0007_attachment_lifecycle.sql';
  sql.exec(readFileSync(new URL(migration, migrations), 'utf8'));
  sql.prepare('INSERT INTO d1_migrations (name) VALUES (?)').run(migration);
  const objects = [];
  const entries = Array.from({ length: 132 }, (_, i) => {
    const group = ['root', 'agent', 'rateLimiter'][i % 3];
    const id = 'blob-' + Math.floor(i / 3);
    const data = Buffer.from('fixture-' + i);
    const digest = createHash('sha256').update(data).digest();
    objects.push({ key: createHash('sha256').update(JSON.stringify([group, id])).digest('hex'),
      digest: digest.toString('hex'), body: data.toString('base64') });
    return { key: JSON.stringify([group, '_storage', id]),
      body: JSON.stringify({ _id: id, size: data.length, sha256: digest.toString('base64') }) };
  });
  const input = snapshot(...entries, bookmark);
  stopBefore(state, 3);
  await assert.rejects(restoreApplication(db, input, { objects }), /RESTORE_FAILED/);
  assert.equal(count('attachment_sources'), 96);
  assert.equal(count('bookmarks'), 0);
  sql.exec("BEGIN; UPDATE attachment_sources SET kind='agent'");
  await assert.rejects(restoreApplication(db, input, { objects }), /MISMATCH/);
  sql.exec('ROLLBACK');
  assert.deepEqual(await restoreApplication(db, input, { objects }), { rows: 1, tables: 19 });
  assert.equal(count('attachment_sources'), 132);
  assert.equal(count('attachment_uploads'), 0);
  assert.equal(count('bookmarks'), 1);
  const batches = state.batches;
  const options = { objects: objects.reverse(), verifyOnly: true, allowImportedState: true };
  await restoreApplication(db, input, options);
  sql.exec("BEGIN; DELETE FROM attachment_sources WHERE source_group='agent'");
  await assert.rejects(restoreApplication(db, input, options), /MISMATCH/);
  sql.exec('ROLLBACK');
  sql.exec("INSERT INTO attachment_uploads VALUES('id','a','comment','req','uploads/id',lower(hex(zeroblob(32))),1,'image/png',0,NULL,'staging')");
  await assert.rejects(restoreApplication(db, input, options), /NOT_ISOLATED/);
  assert.equal(state.batches, batches);
});

test('an active upstream publication blocks restore, an expired lease is retained exactly', async t => {
  const {db,sql,count}=fixture(t,'dev',true);
  const row={host:'example.invalid',key:'fixture',status:'unchanged',count:0,updatedAt:1,
    snapshot:JSON.stringify([['/','a'.repeat(64)]]),lease:'fixture-lease',expires:Date.now()+120000};
  const checkpoint=()=>snapshot(entry('indexNow','checkpoint',row));
  await assert.rejects(restoreApplication(db,checkpoint()),/ACTIVE_INDEXNOW_LEASE/);
  assert.equal(count('index_now'),0);
  row.expires=2;
  await restoreApplication(db,checkpoint());
  assert.deepEqual({...sql.prepare('SELECT host,key,snapshot,lease,expires,status,count,updated_at AS updatedAt FROM index_now').get()},row);
});

test('paginated readback includes multi-byte rows over 1 MB, large checkpoints and ordered resume', async t => {
  const { db, sql, state, count } = fixture(t, 'dev', true);
  const note = '合成记录'.repeat(90_000);
  const pages = JSON.stringify(Array.from({length: 10_000}, (_, i) => ['/test-' + i + '/', 'a'.repeat(64)]));
  const snapshots = snapshot(...many(217),
    entry('textAnnotations', 'long', { ...page, type: 'note', quote: 'q', prefix: '', suffix: '', note, createdAt: 1 }),
    entry('indexNow', 'one', { host: 'example.invalid', key: 'fixture', status: 'baseline', count: 0,
      updatedAt: 1, snapshot: pages, expires: 0, lease: '' }));
  stopBefore(state, 3); // empty checkpoint table, one committed data batch
  await assert.rejects(restoreApplication(db, snapshots), error =>
    error.message === 'SNAPSHOT_RESTORE_FAILED' && !error.cause && !error.stack.includes('private details'));
  assert.equal(count('bookmarks'), 96);
  assert.equal(sql.prepare('SELECT completed FROM import_checkpoint').get().completed, 1);
  await assert.rejects(restoreApplication(db, snapshots, verify), /INCOMPLETE/);
  snapshots.entries.reverse();
  const expected = { rows: 219, tables: 19 };
  assert.deepEqual(await restoreApplication(db, snapshots), expected);
  assert.equal(sql.prepare('SELECT note FROM text_annotations').get().note, note);
  assert.equal(sql.prepare('SELECT snapshot FROM index_now').get().snapshot, pages);
  assert.ok(state.reads.length > 8);
  assert.ok(state.reads.every(({ query, count }) => query.includes('ORDER BY id LIMIT') && count <= 32));
  assert.ok(state.reads.some(({ query }) => query.includes('WHERE id>?')));
  const committed = state.batches;
  sql.exec('PRAGMA query_only=ON');
  assert.deepEqual(await restoreApplication(db, snapshots), expected);
  assert.deepEqual(await restoreApplication(db, snapshots, verify), expected);
  assert.equal(state.batches, committed);
});

test('prefix is bound to the source, ignored entries, projected attachment digest and every stored value', async t => {
  const { db, sql, state, count } = fixture(t);
  const data = snapshot(...many(123), image, entry('comments', 'child', { ...comment, imageIds: ['pic'] }),
    {key:'["agent","threads","thread"]', body:'{}'});
  stopBefore(state, 3);
  await assert.rejects(restoreApplication(db, data, { attachments }), /RESTORE_FAILED/);
  const original = state.batches;
  for (const damaged of [
    { ...data, sourceHash: 'c'.repeat(64) },
    { ...data, entries: data.entries.map((item, n) => n === 122 ? { ...item, body: item.body.replace('Title', 'Edit') } : item) },
    { ...data, entries: data.entries.map((item, n) => n === 125 ? { ...item, body: '{"other":1}' } : item) },
  ]) await assert.rejects(restoreApplication(db, damaged, { attachments }), /CONFLICT/);
  const changed = new Map([['file', { ...attachment, sha256: 'b'.repeat(64) }]]);
  await assert.rejects(restoreApplication(db, data, { attachments: changed }), /CONFLICT/);
  for (const damage of [
    "UPDATE bookmarks SET title='different' WHERE id='item-0'",
    "UPDATE bookmarks SET id='other' WHERE id='item-1'",
    "DELETE FROM bookmarks WHERE id='item-0'",
    "INSERT INTO bookmarks VALUES ('extra',1,'owner','/extra/','title',1)",
    'UPDATE import_checkpoint SET completed=batches', 'DELETE FROM import_checkpoint',
    'ALTER TABLE import_checkpoint ADD COLUMN unexpected INTEGER',
    'CREATE TABLE other (id INTEGER)', 'DROP TRIGGER comments_reply_guard',
    "UPDATE rate_limit_policies SET capacity=1 WHERE name='readerWrites'",
    "INSERT INTO legacy_identities VALUES('extra','unresolved')",
  ]) {
    sql.exec('BEGIN');
    sql.exec(damage);
    await assert.rejects(restoreApplication(db, data, { attachments }), /SNAPSHOT_RESTORE_/);
    sql.exec('ROLLBACK');
  }
  assert.equal(state.batches, original);
  assert.equal(count('bookmarks'), 96);
  assert.deepEqual(await restoreApplication(db, data, { attachments }), { rows: 125, tables: 19 });
});

test('transaction guard rejects a concurrent change after the prefix check', async t => {
  for (const race of [
    "INSERT INTO legacy_identities VALUES ('elsewhere','unresolved')",
    "DELETE FROM bookmarks WHERE id='item-0'",
    'UPDATE import_checkpoint SET completed=2',
    "UPDATE rate_limit_policies SET capacity=1 WHERE name='likes'",
    'DROP TRIGGER comments_reply_guard',
    "UPDATE d1_migrations SET name='other' WHERE id=1",
  ]) {
    const { db, state, sql, count } = fixture(t, 'dev', true);
    state.beforeBatch = () => { if (state.batches === 3) sql.exec(race); };
    await assert.rejects(restoreApplication(db, snapshot(...many(203))), /SNAPSHOT_RESTORE_FAILED/);
    assert.ok(count('bookmarks') <= 96);
    assert.equal(state.batches, 3);
  }
});

test('a lost acknowledgement after committing a data batch resumes from D1, including the final batch', async t => {
  for (const lost of [1, 2, 3]) {
    const { db, state, count } = fixture(t);
    const data = snapshot(...many(137));
    const send = db.batch.bind(db);
    db.batch = async commands => {
      const result = await send(commands);
      if (state.batches === lost) throw Error('lost acknowledgement');
      return result;
    };
    await assert.rejects(restoreApplication(db, data), /RESTORE_FAILED/);
    assert.equal(count('bookmarks'), [0, 0, 96, 137][lost]);
    assert.deepEqual(await restoreApplication(db, data), { rows: 137, tables: 19 });
    assert.equal(state.batches, 3);
  }
});

test('restart inside tombstone sealing and before active-run backfill uses the exact intermediate graph', async t => {
  const { db, state, sql } = fixture(t);
  const id = i => 'node-' + String(i).padStart(4, '0');
  const chain = Array.from({length: 145}, (_, i) => entry('comments', id(i),
    i === 144 ? removed : { ...removed, parentId: id(i + 1) }));
  const runs = Array.from({length: 95}, (_, i) => entry('assistantRuns', 'done-' + i,
    { ...run, requestId: 'old-' + i, promptOrder: 1 + i, status: 'completed' }));
  const data = snapshot(...chain, entry('comments', 'reply', { ...comment, parentId: id(0) }),
    entry('assistantConversations', 'chat', conversation), ...runs, entry('assistantRuns', 'run', run));
  stopBefore(state, 4);
  await assert.rejects(restoreApplication(db, data), /RESTORE_FAILED/);
  assert.equal(sql.prepare('SELECT count(*) AS n FROM comments WHERE deleted_at IS NOT NULL').get().n, 46);
  sql.exec('BEGIN');
  sql.exec("UPDATE comments SET deleted_at=99 WHERE id='node-0000'");
  await assert.rejects(restoreApplication(db, data), /MISMATCH/);
  sql.exec('ROLLBACK');
  stopBefore(state, 7);
  await assert.rejects(restoreApplication(db, data), /RESTORE_FAILED/);
  assert.equal(sql.prepare('SELECT active_run_id FROM assistant_conversations').get().active_run_id, null);
  assert.deepEqual(await restoreApplication(db, data), {rows: 243, tables: 19});
  assert.equal(sql.prepare('SELECT count(*) AS n FROM comments WHERE deleted_at=10').get().n, 145);
  assert.equal(sql.prepare('SELECT active_run_id FROM assistant_conversations').get().active_run_id, 'run');
  assert.deepEqual(sql.prepare('PRAGMA foreign_key_check').all(), []);
});

test('even very deep threads and late constraint failures are checked before any target batch', async t => {
  const { db, state } = fixture(t);
  const id = i => 'node-' + String(i).padStart(5, '0');
  const chain = Array.from({length: 6000}, (_, i) => entry('comments', id(i),
    i === 5999 ? comment : { ...comment, parentId: id(i + 1) }));
  await assert.rejects(restoreApplication(db, snapshot(...chain,
    entry('commentLikes', 'id', {owner:'synthetic', commentId:'orphan'}))), /RESTORE_FAILED/);
  await assert.rejects(restoreApplication(db, snapshot(...many(200),
    entry('bookmarks', 'zz', { ...page, pathname: '/item-0/' }))), /RESTORE_FAILED/);
  assert.equal(state.batches, 0);
});

test('opt-in checkpoints also cover empty and one-batch snapshots when resuming later import phases', async t => {
  for (const data of [snapshot(), snapshot(bookmark), snapshot(...many(97))]) {
    const { db, sql, state } = fixture(t);
    const summary = { rows: data.entries.length, tables: 19 };
    await assert.rejects(restoreApplication(db, data, {...checkpoint, ...verify}), /INCOMPLETE/);
    assert.equal(state.batches, 0);
    assert.deepEqual(await restoreApplication(db, data, checkpoint), summary);
    assert.equal(sql.prepare('SELECT completed=batches AS done FROM import_checkpoint').get().done, 1);
    assert.deepEqual(await restoreApplication(db, data, checkpoint), summary);
    const writes = state.batches;
    sql.exec("INSERT INTO identity_map VALUES('https://issuer.invalid','member','https://issuer.invalid|member','import',1)");
    sql.exec("INSERT INTO legacy_identities VALUES('old','unresolved')");
    sql.exec("INSERT INTO rate_limits VALUES('readerWrites','old',1,0)");
    for (const invalid of [{allowImportedState:true}, {allowImportedState:1}, {checkpoint:'true'},
      Object.create(verify), {get verifyOnly() { throw Error('unexpected getter'); }}]) {
      await assert.rejects(restoreApplication(db, data, invalid), /INPUT/);
    }
    await assert.rejects(restoreApplication(db, data, {...checkpoint, ...verify}), /NOT_ISOLATED/);
    const opts = {...checkpoint, ...verify, allowImportedState:true};
    sql.exec('PRAGMA query_only=ON');
    assert.deepEqual(await restoreApplication(db, data, opts), summary);
    sql.exec('PRAGMA query_only=OFF');
    sql.exec("INSERT INTO operation_receipts VALUES('a','b','c','" + '0'.repeat(64) + "','r',1)");
    await assert.rejects(restoreApplication(db, data, opts), /NOT_ISOLATED/);
    assert.equal(state.batches, writes);
  }
});
