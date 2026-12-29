import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import ts from 'typescript';

const source = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const moduleUrl = text => {
  const { outputText } = ts.transpileModule(text, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  });
  return 'data:text/javascript;base64,' + Buffer.from(outputText).toString('base64');
};
const outbox = moduleUrl(source('worker/lib/outbox.ts'));
const { default: probe } = await import(moduleUrl(
  source('worker/probes/queue.ts').replace("'../lib/outbox'", JSON.stringify(outbox)),
));
const [seed, , verify] = Array.from(
  source('docs/cloudflare-queue-probe.md').matchAll(/\x60{3}sql\n([\s\S]*?)\n\x60{3}/g), m => m[1],
);

function fixture(t, setup = seed) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  sql.exec(source('migrations/0001_environment.sql'));
  sql.exec(source('migrations/0004_outbox.sql'));
  sql.exec(setup);
  const DB = {
    prepare(query) {
      const stmt = sql.prepare(query);
      function bind(...values) {
        const execute = () => ({
          results: stmt.all(...values),
          meta: { changes: sql.prepare('SELECT changes() AS n').get().n },
        });
        return { execute, run: async () => execute(), all: async () => execute(),
          first: async () => execute().results[0] ?? null };
      }
      return { bind, ...bind() };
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
  const sent = [];
  const directDlq = [];
  const env = {
    APP_ENV: 'dev', QUEUE_PROBE: 'synthetic-v1', TASKS_NAME: 'probe-tasks', DLQ_NAME: 'probe-dlq', DB,
    TASKS: {
      async send(body) { sent.push(structuredClone(body)); },
      async sendBatch(entries) { sent.push(...entries.map(({ body }) => structuredClone(body))); },
    },
    DLQ: {
      async send(body) { directDlq.push(body); },
      async sendBatch(entries) { directDlq.push(...entries); },
    },
  };
  const schedule = () => probe.scheduled({}, env);
  const passed = () => sql.prepare(verify).get().passed;
  const message = name => {
    const id = sql.prepare('SELECT id FROM outbox WHERE resource_id=?').get(name).id;
    return { id, generation: 0 };
  };
  async function deliver(body, attempts = 1, queue = env.TASKS_NAME) {
    const actions = [];
    await probe.queue({
      queue,
      messages: [{
        body, attempts, ack() { actions.push('ack'); },
        retry(options) { assert.deepEqual(options, { delaySeconds: 1 }); actions.push('retry'); },
      }],
      retryAll() { actions.push('retryAll'); },
    }, env);
    assert.equal(actions.length, 1);
    return actions[0];
  }
  return { sql, env, sent, directDlq, schedule, passed, message, deliver };
}

test('the probe never exposes an HTTP trigger', async () => {
  for (const method of ['GET', 'POST', 'DELETE']) {
    const response = await probe.fetch(new Request('https://example.invalid/run', { method }));
    assert.equal(response.status, 404);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(await response.text(), '');
  }
});

test('one Cron scan, concurrent duplicates, native retry and a broker-forwarded dead letter', async t => {
  const { env, sent, directDlq, schedule, passed, message, deliver } = fixture(t);
  const duplicate = message('duplicate');
  const retry = message('retry');
  const poison = message('poison');
  assert.equal(passed(), 0);
  await schedule();
  await schedule();
  const byId = (a, b) => a.id.localeCompare(b.id);
  assert.deepEqual(sent.slice().sort(byId), [duplicate, duplicate, retry, poison]);
  assert.deepEqual(await Promise.all([deliver(duplicate), deliver(duplicate)]), ['ack', 'ack']);
  assert.equal(await deliver(retry), 'retry');
  assert.equal(await deliver(retry, 2), 'ack');
  assert.equal(await deliver(poison), 'retry');
  assert.equal(await deliver(poison, 2), 'retry');
  assert.equal(passed(), 0);
  // Simulate the broker moving poison to the DLQ with a fresh attempt counter.
  assert.equal(await deliver(poison, 1, env.DLQ_NAME), 'ack');
  assert.equal(passed(), 1);
  assert.equal(await deliver(duplicate, 2), 'ack');
  assert.equal(await deliver(retry, 3), 'ack');
  assert.equal(await deliver(poison, 2, env.DLQ_NAME), 'ack');
  await schedule();
  assert.equal(sent.length, 4);
  assert.deepEqual(directDlq, []);
  assert.equal(passed(), 1);
});

test('production, mismatched or missing bindings and invalid permits cannot activate the probe', async t => {
  for (const mutate of [
    ({ env }) => { env.APP_ENV = 'production'; },
    ({ env }) => { env.QUEUE_PROBE = 'other'; },
    ({ env }) => { env.DLQ_NAME = env.TASKS_NAME; },
    ({ env }) => { env.DLQ = env.TASKS; },
    ({ env }) => { delete env.DLQ; },
    ({ env }) => { delete env.TASKS; },
    ({ env }) => { delete env.DB; },
    ({ sql }) => sql.exec('DELETE FROM queue_probe'),
    ({ sql }) => sql.exec("UPDATE queue_probe SET marker='other'"),
    ({ sql }) => sql.exec('UPDATE queue_probe SET expires_at=0'),
    ({ sql }) => sql.exec('UPDATE queue_probe SET expires_at=expires_at+3600000'),
    ({ sql }) => sql.exec("DELETE FROM outbox WHERE resource_id='poison'"),
    ({ sql }) => sql.exec("INSERT INTO outbox (id,event_key,kind,resource_id,revision,not_before,created_at,updated_at,next_at) VALUES ('00000000-0000-4000-8000-000000000004','other','other','other','1',0,0,0,0)"),
  ]) {
    const f = fixture(t);
    mutate(f);
    await f.schedule();
    assert.equal(await f.deliver(f.message('duplicate')), 'retryAll');
    assert.deepEqual(f.sent, []);
    assert.equal(f.sql.prepare('SELECT count(*) AS n FROM queue_probe_log').get().n, 0);
  }
  for (const setup of [
    seed.replace("(1, 'dev')", "(1, 'production')"),
    seed.replace("'probe:retry'", "'probe:other'"),
    seed.replace("'queue-probe'", "'other'"),
  ]) {
    const f = fixture(t, setup);
    await f.schedule();
    assert.deepEqual(f.sent, []);
    assert.equal(await f.deliver(f.message('retry')), 'retryAll');
  }
});

test('reject unknown envelopes, unexpected queue names and premature or unrelated dead letters', async t => {
  const { sql, env, schedule, message, deliver } = fixture(t);
  await schedule();
  const duplicate = message('duplicate');
  const poison = message('poison');
  assert.equal(await deliver(duplicate, 1, 'other'), 'retryAll');
  for (const body of [null, {}, { ...duplicate, id: 'other' }, { ...duplicate, generation: 1 },
    { ...duplicate, payload: 'unexpected' }]) {
    assert.equal(await deliver(body), 'retry');
  }
  assert.equal(await deliver(duplicate, 0), 'retry');
  assert.equal(await deliver(duplicate, 1, env.DLQ_NAME), 'retry');
  assert.equal(await deliver(poison, 1, env.DLQ_NAME), 'retry');
  assert.equal(sql.prepare('SELECT count(*) AS n FROM queue_probe_log').get().n, 0);
  assert.equal(await deliver(poison), 'retry');
  assert.equal(await deliver(poison, 1, env.DLQ_NAME), 'retry');
  assert.equal(sql.prepare("SELECT count(*) AS n FROM outbox WHERE status='queued'").get().n, 3);
});
