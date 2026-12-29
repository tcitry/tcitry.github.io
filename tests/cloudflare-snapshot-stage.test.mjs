import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { stageSnapshot } from '../scripts/snapshot/stage.mjs';

const verify = { verifyOnly: true };
const sample = (extra = {}) => ({
  batch: 's0', version: 1, sourceHash: 'a'.repeat(64),
  entries: [
    { key: '["root","comments","private-id"]', body: '{"number":9223372036854775807,"score":1.0}' },
    { key: '["agent","messages","private-id"]', body: '{"text":"合成🌐"}' },
  ],
  ...extra,
});
const stats = ({ entries }) => ({
  entries: entries.length,
  bytes: entries.reduce((n, { body }) => n + Buffer.byteLength(body), 0),
});

function fixture(t) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  sql.exec('PRAGMA foreign_keys = ON');
  const state = { writes: 0, inserts: 0, failAt: -1 };
  const db = {
    prepare(query) {
      const statement = sql.prepare(query);
      function bind(...values) {
        const run = () => {
          state.writes++;
          const meta = statement.run(...values);
          if (query.startsWith('INSERT INTO snapshot_chunks') && ++state.inserts === state.failAt) {
            throw Error('private-id: synthetic database exception with private-body');
          }
          return { meta };
        };
        return { run, first: () => statement.get(...values) ?? null, all: () => ({ results: statement.all(...values) }) };
      }
      return { ...bind(), bind };
    },
    async batch(statements) {
      sql.exec('BEGIN');
      try {
        const results = statements.map(stmt => stmt.run());
        sql.exec('COMMIT');
        return results;
      } catch (error) {
        sql.exec('ROLLBACK');
        throw error;
      }
    },
  };
  const count = () => sql.prepare('SELECT count(*) AS n FROM snapshot_chunks').get().n;
  return { db, sql, state, count };
}

test('large UTF-8 and Base64 entries, empty bodies and exact numeric JSON all round-trip across pages', async t => {
  const { db, sql, state } = fixture(t);
  const data = sample();
  data.entries.push(
    { key: '["root","_schema","empty"]', body: '' },
    { key: '["root","_schema","base64"]', body: Buffer.alloc(900_001, 227).toString('base64') },
    { key: '["root","comments","unicode"]', body: '"'+ 'x'.repeat(49150) + '🌐汉字'.repeat(20_000) + '"' },
  );
  assert.deepEqual(await stageSnapshot(db, data), stats(data));
  const rows = sql.prepare('SELECT * FROM snapshot_chunks ORDER BY seq').all();
  assert.ok(rows.length > 16 && rows.every(row => Buffer.byteLength(row.body) <= 48 * 1024));
  for (const {key, body} of data.entries) {
    const reassembled = rows.filter(r => r.entry_key === key).map(r => r.body).join('');
    assert.ok(Buffer.from(body).equals(Buffer.from(reassembled)));
  }
  data.entries.reverse();
  const writes = state.writes;
  assert.deepEqual(await stageSnapshot(db, data), stats(data));
  assert.deepEqual(await stageSnapshot(db, data, verify), stats(data));
  assert.equal(state.writes, writes);
});

test('S0 and S1 retain independent values, additions and deletions, even when one batch is empty', async t => {
  const { db, sql } = fixture(t);
  const before = sample();
  const after = sample({ batch: 's1', sourceHash: 'f'.repeat(64) });
  after.entries[0].body = '{"revised":true}';
  after.entries[1].key = '["root","comments","another-id"]';
  for (const data of [before, after, sample({ batch: 'empty', entries: [] })]) {
    assert.deepEqual(await stageSnapshot(db, data), stats(data));
  }
  assert.equal(sql.prepare('SELECT count(*) AS n FROM snapshot_batches WHERE sealed=1').get().n, 3);
  for (const data of [after, before]) assert.deepEqual(await stageSnapshot(db, data, verify), stats(data));
});

test('interrupted transactions resume only from a verified prefix, with no raw database error or input exposed', async t => {
  const { db, sql, state, count } = fixture(t);
  const data = sample({ entries: Array.from({ length: 104 }, (_, i) => ({
    key: JSON.stringify(['root', 'comments', String(i).padStart(3, '0')]), body: '{"text":"private-body"}',
  })) });
  state.failAt = 52;
  await assert.rejects(stageSnapshot(db, data), error =>
    error.message === 'SNAPSHOT_STAGE_DATABASE' && error.cause === undefined && !error.stack.includes('private-'));
  assert.equal(count(), 50);
  assert.equal(sql.prepare('SELECT sealed FROM snapshot_batches').get().sealed, 0);
  const writes = state.writes;
  await assert.rejects(stageSnapshot(db, data, verify), /SNAPSHOT_STAGE_UNSEALED/);
  const changed = structuredClone(data);
  changed.entries.at(-1).body = '{"text":"private-edit"}';
  await assert.rejects(stageSnapshot(db, changed), /SNAPSHOT_STAGE_CONFLICT/);
  assert.equal(state.writes, writes);
  const inserts = state.inserts;
  assert.deepEqual(await stageSnapshot(db, data), stats(data));
  assert.equal(state.inserts - inserts, 54);
  assert.equal(count(), 104);
  assert.deepEqual(await stageSnapshot(db, data, verify), stats(data));
});

test('corruption before a resume or after sealing is never silently repaired', async t => {
  for (const damage of [
    "UPDATE snapshot_chunks SET body='different' WHERE seq=0",
    "UPDATE snapshot_chunks SET body=CAST(x'FF' AS TEXT) WHERE seq=0",
    "UPDATE snapshot_chunks SET entry_key='other' WHERE seq=0",
    "UPDATE snapshot_chunks SET part=17 WHERE seq=0",
    'DELETE FROM snapshot_chunks WHERE seq=0',
    'DELETE FROM snapshot_chunks WHERE seq=1',
    "INSERT INTO snapshot_chunks VALUES('s0',2,'extra',0,'extra')",
    "UPDATE snapshot_batches SET sealed=0; UPDATE snapshot_chunks SET body='changed' WHERE seq=0",
  ]) {
    const { db, sql, state } = fixture(t);
    await stageSnapshot(db, sample());
    sql.exec(damage);
    const writes = state.writes;
    await assert.rejects(stageSnapshot(db, sample(), verify), /SNAPSHOT_STAGE_(MISMATCH|UNSEALED)/);
    await assert.rejects(stageSnapshot(db, sample()), /SNAPSHOT_STAGE_MISMATCH/);
    assert.equal(state.writes, writes);
  }
});

test('verify-only never provisions a schema or a missing batch and reruns reject same-name conflicts', async t => {
  const { db, state } = fixture(t);
  await assert.rejects(stageSnapshot(db, sample(), verify), /SNAPSHOT_STAGE_MISSING/);
  assert.equal(state.writes, 0);
  await stageSnapshot(db, sample());
  const writes = state.writes;
  await assert.rejects(stageSnapshot(db, sample({batch: 's1'}), verify), /SNAPSHOT_STAGE_MISSING/);
  for (const conflict of [sample({sourceHash: 'b'.repeat(64)}), sample({entries: []})]) {
    await assert.rejects(stageSnapshot(db, conflict), /SNAPSHOT_STAGE_CONFLICT/);
    await assert.rejects(stageSnapshot(db, conflict, verify), /SNAPSHOT_STAGE_CONFLICT/);
  }
  assert.equal(state.writes, writes);
  assert.deepEqual(await stageSnapshot(db, sample(), verify), stats(sample()));
});

test('requires an empty or exactly matching isolated schema, including on a second run', async t => {
  for (const ddl of [
    'CREATE TABLE comments(id TEXT)',
    'CREATE TABLE d1_migrations(id TEXT)',
    'CREATE TABLE snapshot_batches(id TEXT); CREATE TABLE snapshot_chunks(id TEXT)',
    'CREATE VIEW incompatible AS SELECT 1',
  ]) {
    const { db, sql, state } = fixture(t);
    sql.exec(ddl);
    await assert.rejects(stageSnapshot(db, sample()), /SNAPSHOT_STAGE_NOT_ISOLATED/);
    assert.equal(state.writes, 0);
  }
  const { db, sql, state } = fixture(t);
  sql.exec('CREATE TABLE _cf_KV (key TEXT PRIMARY KEY, value BLOB)');
  await stageSnapshot(db, sample());
  const writes = state.writes;
  sql.exec('CREATE TRIGGER unexpected AFTER INSERT ON snapshot_chunks BEGIN SELECT 1; END;');
  await assert.rejects(stageSnapshot(db, sample({batch: 's1'})), /SNAPSHOT_STAGE_NOT_ISOLATED/);
  await assert.rejects(stageSnapshot(db, sample(), verify), /SNAPSHOT_STAGE_NOT_ISOLATED/);
  assert.equal(state.writes, writes);
});

test('reject malformed inputs, duplicate keys and accidental non-boolean mode before writing', async t => {
  const { db, state } = fixture(t);
  const row = sample().entries[0];
  await assert.rejects(stageSnapshot(db, sample({entries: [row, row]})), /SNAPSHOT_STAGE_DUPLICATE_KEY/);
  for (const invalid of [
    {batch: ''}, {version: 2}, {sourceHash: 'B'.repeat(64)}, {entries: null},
    {entries: [{...row, key: '[1]'}]}, {entries: [{...row, key: 'private-not-json'}]},
    {entries: [{...row, body: '\ud800'}]}, {entries: [{...row, body: null}]},
  ]) await assert.rejects(stageSnapshot(db, sample(invalid)), /SNAPSHOT_STAGE_INVALID/);
  for (const options of [{ verifyOnly: 'true' }, { verify: true }, null]) {
    await assert.rejects(stageSnapshot(db, sample(), options), /SNAPSHOT_STAGE_INVALID/);
  }
  assert.equal(state.writes, 0);
});
