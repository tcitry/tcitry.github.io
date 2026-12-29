import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import ts from 'typescript';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const {outputText} = ts.transpileModule(read('worker/lib/rate-limits.ts'), {
  compilerOptions: {target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext},
});
const {prepareRateLimit, prepareRateLimitSeed} =
  await import('data:text/javascript;base64,' + Buffer.from(outputText).toString('base64'));
const migration = read('migrations/0005_rate_limits.sql');

// Exercise the actual prepared SQL and trigger bodies. This in-memory adapter
// supplies D1 batch rollback semantics without creating any Cloudflare bindings.
function fixture(t) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  sql.exec(migration);
  sql.exec('CREATE TABLE writes (id TEXT PRIMARY KEY) STRICT');
  const db = {
    prepare: query => ({bind: (...args) => () => sql.prepare(query).run(...args)}),
    batch(statements) {
      sql.exec('BEGIN');
      try {
        statements.forEach(run => run());
        sql.exec('COMMIT');
      } catch (error) {
        sql.exec('ROLLBACK');
        throw error;
      }
    },
  };
  const charge = (operationId, now, name = 'commentWrites', owner = 'account') =>
    prepareRateLimit(db, {name, owner, operationId, now});
  const seed = overrides => prepareRateLimitSeed(db, {
    name: 'commentWrites', key: 'account', value: 0.5, ts: 1000, shard: 0, ...overrides,
  });
  const balance = (name = 'commentWrites', owner = 'account') =>
    sql.prepare('SELECT value, ts FROM rate_limits WHERE name = ? AND owner = ?').get(name, owner);
  const write = id => db.prepare('INSERT INTO writes VALUES (?)').bind(id);
  const count = () => sql.prepare('SELECT count(*) AS n FROM rate_limit_charges').get().n;
  return {db, sql, charge, seed, balance, write, count};
}

// Frozen from the eight deployed definitions. Keep the test independent of
// the old runtime so removing the old packages does not remove the contract.
const limits = {
  readerWrites: [60, 30],
  commentWrites: [6, 3],
  likes: [30, 10],
  commentAvatarSync: [2, 1],
  commentUploads: [12, 8],
  consultationWrites: [30, 10],
  assistantQuestions: [12, 4],
  assistantThreads: [6, 3],
};

test('each bucket starts full, refills continuously and caps idle credit', t => {
  const {sql, charge, balance} = fixture(t);
  assert.equal(sql.prepare('SELECT count(*) AS n FROM rate_limit_policies').get().n, 8);
  for (const [name, [perMinute, capacity]] of Object.entries(limits)) {
    const start = 1_800_000_000_123;
    const next = start + 60_000 / perMinute;
    for (let i = 0; i < capacity; i++) charge(String(i), start, name)();
    assert.throws(charge('next', start, name), /RATE_LIMITED/);
    assert.throws(charge('next', next - 1, name), /RATE_LIMITED/);
    assert.deepEqual({...balance(name)}, {value: 0, ts: start});
    charge('next', next, name)();
    assert.deepEqual({...balance(name)}, {value: 0, ts: next});
    charge('idle', next + 600_000, name)();
    assert.equal(balance(name).value, capacity - 1);
  }
});

test('same account across sessions and resources shares a bucket, other owners and names stay independent', t => {
  const {charge, balance, count} = fixture(t);
  const sessionA = {owner: 'account'};
  const sessionB = {owner: 'account'};
  charge('article-1', 0, 'likes', sessionA.owner)();
  charge('comment-1', 200, 'likes', sessionB.owner)();
  assert.equal(balance('likes').value, 8.1);
  assert.throws(charge('article-1', 201, 'likes', sessionB.owner), /RATE_LIMIT_REPLAY/);
  charge('article-1', 201, 'likes', 'other')();
  charge('article-1', 201, 'readerWrites')();
  assert.equal(balance('likes', 'other').value, 9);
  assert.equal(balance('readerWrites').value, 29);
  assert.equal(count(), 4);
});

test('replay takes precedence over exhaustion and survives resource deletion, idle time and attempted receipt cleanup', t => {
  const {db, sql, write, charge, count, balance} = fixture(t);
  const attempt = now => charge('sync', now, 'commentAvatarSync');
  db.batch([attempt(1), write('first')]);
  sql.exec('DELETE FROM writes');
  assert.throws(() => db.batch([write('second'), attempt(1)]), /RATE_LIMIT_REPLAY/);
  assert.equal(sql.prepare('SELECT count(*) AS n FROM writes').get().n, 0);
  assert.throws(() => sql.exec('DELETE FROM rate_limit_charges'), /RATE_LIMIT_RECEIPT_IMMUTABLE/);
  assert.throws(() => sql.exec('UPDATE rate_limit_charges SET ts = 2'), /RATE_LIMIT_RECEIPT_IMMUTABLE/);
  assert.throws(() => sql.exec('INSERT OR REPLACE INTO rate_limit_charges SELECT * FROM rate_limit_charges'),
    /RATE_LIMIT_REPLAY/);
  assert.throws(attempt(86_400_001), /RATE_LIMIT_REPLAY/);
  assert.deepEqual({...balance('commentAvatarSync')}, {value: 0, ts: 1});
  assert.equal(count(), 1);
});

test('a failed business write, exhausted quota or repeated operation rolls the entire batch back', t => {
  const {db, charge, seed, write, balance, count} = fixture(t);
  const first = charge('first', 1000);
  assert.throws(() => db.batch([first, write('collision'), write('collision')]), /UNIQUE/);
  assert.equal(balance(), undefined);
  assert.equal(count(), 0);
  seed({value: 1})();
  assert.throws(() => db.batch([first, charge('second', 1000)]), /RATE_LIMITED/);
  assert.throws(() => db.batch([first, first]), /RATE_LIMIT_REPLAY/);
  assert.equal(balance().value, 1);
  assert.equal(count(), 0);
  db.batch([first, write('accepted')]);
  assert.throws(() => db.batch([write('new'), charge('second', 1000)]), /RATE_LIMITED/);
  db.batch([write('new'), charge('second', 11_000)]);
  assert.equal(count(), 2);
  assert.equal(balance().value, 0);
});

test('legacy fractional balances and clocks round-trip, replayed imports cannot replenish spent tokens', t => {
  const {db, seed, balance, charge, count} = fixture(t);
  db.batch([seed(), seed()]);
  assert.deepEqual({...balance()}, {value: 0.5, ts: 1000});
  assert.equal(count(), 0);
  assert.throws(() => db.batch([seed({key: 'other'}), seed({ts: 999})]), /RATE_LIMIT_SEED_CONFLICT/);
  assert.equal(balance('commentWrites', 'other'), undefined);
  assert.throws(seed({value: 1}), /RATE_LIMIT_SEED_CONFLICT/);
  assert.throws(charge('new', 5999), /RATE_LIMITED/);
  charge('new', 6000)();
  assert.throws(seed(), /RATE_LIMIT_SEED_CONFLICT/);
  assert.deepEqual({...balance()}, {value: 0, ts: 6000});
  assert.equal(count(), 1);
});

test('an out-of-order Worker timestamp cannot move the refill clock backwards', t => {
  const {seed, balance, charge} = fixture(t);
  seed({value: 1})();
  charge('delayed', 10)();
  assert.deepEqual({...balance()}, {value: 0, ts: 1000});
  assert.throws(charge('next', 10_999), /RATE_LIMITED/);
  charge('next', 11_000)();
});

test('unknown policies, broken identities, invalid timestamps and unsupported source states fail closed', t => {
  const {db, seed, charge, balance, count} = fixture(t);
  for (const bad of [
    {name: '__proto__'}, {key: ''}, {key: undefined}, {key: 'a\0b'}, {shard: 1}, {shard: undefined},
    {ts: -1}, {ts: 0.1}, {ts: 2 ** 53}, {value: -1}, {value: NaN}, {value: Infinity}, {value: '1'},
  ]) assert.throws(() => seed(bad), /RATE_LIMIT_SEED_INVALID/);
  assert.throws(seed({value: 3.01}), /RATE_LIMIT_SEED_INVALID/);
  for (const args of [[' ', 0], ['ok', -1], ['ok', 0, 'missing'], ['ok', 0, 'likes', '']]) {
    assert.throws(() => charge(...args), /RATE_LIMIT_INVALID/);
  }
  assert.throws(db.prepare('INSERT INTO rate_limit_charges VALUES (?, ?, ?, ?)').bind('bad', 'acct', 'x', 0),
    /RATE_LIMIT_SEED_INVALID/);
  assert.equal(balance(), undefined);
  assert.equal(count(), 0);
});
