import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import ts from 'typescript';

const source = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
function moduleUrl(input) {
  const { outputText } = ts.transpileModule(input, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  });
  return 'data:text/javascript;base64,' + Buffer.from(outputText).toString('base64');
}
const shared = moduleUrl(source('src/lib/article-storage-path.ts'));
const pathModule = moduleUrl(source('worker/lib/reader-path.ts').replace('../../src/lib/article-storage-path', shared));
const { bookmarkRequest } = await import(moduleUrl(source('worker/lib/bookmarks.ts').replace('./reader-path', pathModule)));

const first = { owner: 'fixture-owner-one', sid: 'a', expiresAt: Number.MAX_SAFE_INTEGER };
const second = { ...first, owner: 'fixture-owner-two' };
const pathname = '/posts/%74est';
const request = (n, bookmarked = true, extra = {}) => ({
  requestId: 'bookmark-request-' + n, pathname, title: '  Test article  ', bookmarked, ...extra,
});
const result = (bookmarked, changed = false) => ({ data: { bookmarked }, changed });
const rejected = (promise, code) => assert.rejects(promise, error => error.message === code);

function fixture(t) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  sql.exec('PRAGMA foreign_keys=ON');
  for (const name of readdirSync(new URL('../migrations/', import.meta.url)).filter(n => /^000[1-6]_/.test(n)).sort()) {
    sql.exec(source('migrations/' + name));
  }
  sql.exec("INSERT INTO backend_environment VALUES(1,'dev')");
  const db = {
    withSession(mode) {
      assert.equal(mode, 'first-primary');
      return db;
    },
    prepare(query) {
      const stmt = sql.prepare(query);
      return {
        bind(...values) {
          return {
            first: async () => stmt.get(...values) ?? null,
            all: async () => ({ results: stmt.all(...values) }),
            run: () => ({ meta: stmt.run(...values) }),
          };
        },
      };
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
  const call = (action, data, actor = first) => bookmarkRequest(db, actor, action, data);
  const set = (data, actor) => call('set', data, actor);
  const count = table => sql.prepare('SELECT count(*) AS n FROM ' + table).get().n;
  const effects = () => ['bookmarks', 'operation_receipts', 'rate_limit_charges', 'outbox'].map(count);
  return { sql, call, set, effects };
}

test('canonical reads and explicit toggles are isolated by verified owner across sessions', async t => {
  const { sql, call, set, effects } = fixture(t);
  const otherSession = { ...first, sid: 'new-session' };
  assert.deepEqual(await call('get', {pathname}), result(false));
  assert.deepEqual(await set(request(1)), result(true, true));
  assert.deepEqual(await call('get', { pathname: '/posts/test/' }, otherSession), result(true));
  assert.deepEqual(await call('get', {pathname}, second), result(false));
  assert.deepEqual(await call('list', {limit: 1}, second), { data: {items: [], cursor: null}, changed: false });
  assert.deepEqual(await set(request(1), second), result(true, true));
  const before = sql.prepare('SELECT * FROM bookmarks WHERE owner=?').get(first.owner);
  assert.equal(before.title, 'Test article');
  assert.equal(before.pathname, '/posts/test/');
  assert.deepEqual(await set(request(2, true, { title: 'Updated page title' }), otherSession), result(true));
  assert.deepEqual(sql.prepare('SELECT * FROM bookmarks WHERE owner=?').get(first.owner), before);
  assert.deepEqual(await set(request(3, false), otherSession), result(false, true));
  assert.deepEqual(await set(request(4, false)), result(false));
  assert.deepEqual(await call('get', {pathname}, second), result(true));
  assert.deepEqual(effects(), [1, 5, 3, 3]);
  const events = sql.prepare("SELECT * FROM outbox WHERE kind='bookmark.changed'").all();
  assert.equal(events.length, 3);
  for (const event of events) {
    assert.match(event.resource_id, /^[0-9a-f-]{36}$/);
    assert.equal(event.event_key, 'bookmark:' + event.resource_id);
    assert.equal(event.status, 'ready');
    assert.equal(sql.prepare('SELECT action FROM operation_receipts WHERE result_id=?').get(event.resource_id).action,
      'bookmark.set');
    assert.doesNotMatch(JSON.stringify(event), /fixture-owner|posts|article|bookmark-request/);
  }
  assert.equal(sql.prepare("SELECT count(*) AS n FROM rate_limit_charges WHERE name='readerWrites'").get().n, 3);
});

test('retries of changes and no-ops return current state, never revert a later change or accept new arguments', async t => {
  const { set, effects } = fixture(t);
  assert.deepEqual(await set(request(1, false)), result(false));
  assert.deepEqual(await set(request(2)), result(true, true));
  assert.deepEqual(await set(request(1, false)), result(true));
  assert.deepEqual(await set(request(3)), result(true));
  assert.deepEqual(await set(request(4, false)), result(false, true));
  assert.deepEqual(await set(request(3)), result(false));
  assert.deepEqual(await set(request(2, true, {pathname: '/posts/test/', title: 'Test article'})), result(false));
  for (const change of [{title: 'Other title'}, {pathname: '/other/'}, {bookmarked: false}]) {
    await rejected(set(request(2, true, change)), 'REQUEST_CONFLICT');
  }
  assert.deepEqual(effects(), [0, 4, 2, 2]);
});

test('overlapping requests, including simultaneous no-ops, commit one debit per actual transition', async t => {
  const { set, effects } = fixture(t);
  const additions = await Promise.all(Array.from({ length: 20 }, (_, i) => set(request(i % 10))));
  assert.equal(additions.filter(item => item.changed).length, 1);
  assert.ok(additions.every(item => item.data.bookmarked));
  assert.deepEqual(effects(), [1, 10, 1, 1]);
  const removals = await Promise.all(Array.from({ length: 20 }, (_, i) => set(request(i + 100, false))));
  assert.equal(removals.filter(item => item.changed).length, 1);
  assert.ok(removals.every(item => !item.data.bookmarked));
  assert.deepEqual(effects(), [0, 30, 2, 2]);
});

test('quota exhaustion rolls back the receipt and event, but does not block an unchanged state', async t => {
  const { set, sql, effects } = fixture(t);
  sql.prepare("INSERT INTO rate_limits VALUES ('readerWrites',?,0,?)").run(first.owner, Date.now() + 60_000);
  await rejected(set(request(1)), 'RATE_LIMITED');
  assert.deepEqual(effects(), [0, 0, 0, 0]);
  assert.deepEqual(await set(request(2, false)), result(false));
  assert.deepEqual(effects(), [0, 1, 0, 0]);
  sql.exec('UPDATE rate_limits SET value=1');
  assert.deepEqual(await set(request(1)), result(true, true));
  assert.deepEqual(await set(request(1)), result(true));
  await rejected(set(request(3, false)), 'RATE_LIMITED');
  assert.deepEqual(effects(), [1, 2, 1, 1]);
});

test('a failed outbox or business mutation rolls back every write in the batch', async t => {
  for (const target of ['outbox', 'bookmarks']) {
    const { set, sql, effects } = fixture(t);
    sql.exec('CREATE TRIGGER fail BEFORE INSERT ON ' + target + " BEGIN SELECT RAISE(ABORT,'TEST_FAILURE'); END");
    await assert.rejects(set(request(1)), /TEST_FAILURE/);
    assert.deepEqual(effects(), [0, 0, 0, 0]);
    assert.equal(sql.prepare('SELECT count(*) AS n FROM rate_limits').get().n, 0);
    sql.exec('DROP TRIGGER fail');
    assert.deepEqual(await set(request(1)), result(true, true));
  }
});

test('keyset pagination respects ties and fractional times, concurrent insert and deletion, and account boundaries', async t => {
  const { sql, call } = fixture(t);
  const insert = sql.prepare('INSERT INTO bookmarks VALUES (?,?,?,?,?,?)');
  const ms = 1_800_000_000_000;
  for (const [id, fraction, stamp] of [['a', 0.5, ms], ['b', 0.5, ms], ['c', 0.75, ms], ['d', 0.875, ms-1]]) {
    insert.run(id, ms + fraction, first.owner, '/' + id + '/', 'Title', stamp);
  }
  insert.run('e', ms, second.owner, '/other/', 'Other', ms);
  const firstPage = await call('list', {limit: 2, cursor: null});
  assert.deepEqual(firstPage.data.items, [
    { pathname: '/c/', title: 'Title', updatedAt: ms },
    { pathname: '/b/', title: 'Title', updatedAt: ms },
  ]);
  assert.equal(firstPage.changed, false);
  const cursor = firstPage.data.cursor;
  assert.equal(typeof cursor, 'string');
  assert.doesNotMatch(atob(cursor.replaceAll('-', '+').replaceAll('_', '/')), /fixture-owner|Title/);
  await rejected(call('list', {limit: 2, cursor}, second), 'INVALID_INPUT');
  await rejected(call('list', {limit: 2, cursor: cursor.slice(0, -2) + 'AA'}), 'INVALID_INPUT');
  sql.exec("DELETE FROM bookmarks WHERE id='b'");
  insert.run('latest', ms, first.owner, '/latest/', 'Later', ms + 1);
  assert.deepEqual(await call('list', {limit: 2, cursor}), {
    data: {items: [
      {pathname: '/a/', title: 'Title', updatedAt: ms},
      {pathname: '/d/', title: 'Title', updatedAt: ms - 1},
    ], cursor: null}, changed: false,
  });
  assert.equal((await call('list', {limit: 50})).data.items.length, 4);
});

test('authentication, exact fields, page inputs, request IDs and pagination are mandatory before any write', async t => {
  const { call, effects } = fixture(t);
  for (const actor of [null, {...first, owner: ''}, {...first, expiresAt: Date.now() - 1}, {...first, expiresAt: NaN}]) {
    for (const action of ['get', 'set', 'list']) await rejected(call(action, {}, actor), 'UNAUTHENTICATED');
  }
  for (const bad of [
    null, [], {}, {pathname: '//other'}, {pathname: '/ok', owner: 'not-me'},
    Object.create({ pathname }), {get pathname() { throw Error('accessor should never run'); }},
  ]) await rejected(call('get', bad), 'INVALID_INPUT');
  for (const overwrite of [
    {title: ''}, {title: 1}, {bookmarked: 1}, {bookmarked: 'true'}, {requestId: undefined},
    {requestId: 'x'.repeat(15)}, {requestId: 'x'.repeat(101)}, {requestId: 'x'.repeat(16) + '!'},
    {pathname: '/%2F'}, {owner: 'not-me'}, {updatedAt: 123}, {sid: 'fake-session'},
  ]) await rejected(call('set', request(1, true, overwrite)), 'INVALID_INPUT');
  for (const bad of [
    {}, {limit: '1'}, {limit: 0}, {limit: 51}, {limit: 1.5}, {limit: NaN}, {limit: 1, owner: 'not-me'},
    ...[false, undefined, '', '/', 'A', 'a'.repeat(561), btoa('[]')].map(cursor => ({limit: 1, cursor})),
  ]) await rejected(call('list', bad), 'INVALID_INPUT');
  await rejected(call('other', {pathname}), 'INVALID_INPUT');
  assert.deepEqual(effects(), [0, 0, 0, 0]);
});
