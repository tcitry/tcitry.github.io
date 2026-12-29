import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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
const paths = moduleUrl(source('worker/lib/reader-path.ts').replace('../../src/lib/article-storage-path', shared));
const { readerRequest } = await import(moduleUrl(source('worker/lib/reader.ts').replace('./reader-path', paths)));

const user = { owner: 'synthetic-reader', sid: 'session-a', expiresAt: Number.MAX_SAFE_INTEGER };
const other = { ...user, owner: 'synthetic-other' };
const page = { pathname: '/%74est' };
const title = '  Private title  ';
const key = n => ({ requestId: 'synthetic-request-' + n });
const mark = (n, status = 'later') => ({ ...key(n), ...page, title, status });
const create = (n, extra) => ({
  ...key(n), ...page, title, type: 'highlight', quote: '  Private text  ', prefix: ' < ', suffix: ' > ', ...extra,
});
const remove = (n, id) => ({ ...key(n), id });
const status = (status, changed = false) => ({ data: { status }, changed });
const rejected = (promise, code = 'INVALID_INPUT') => assert.rejects(promise, error => error.message === code);

function fixture(t) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  const time = { now: 1_800_000_000_000 };
  t.mock.method(Date, 'now', () => time.now);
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
            run: () => ({ results: stmt.all(...values), meta: sql.prepare('SELECT changes() AS changes').get() }),
          };
        },
      };
    },
    async batch(statements) {
      sql.exec('BEGIN');
      try {
        const result = statements.map(stmt => stmt.run());
        sql.exec('COMMIT');
        return result;
      } catch (error) {
        sql.exec('ROLLBACK');
        throw error;
      }
    },
  };
  const call = (action, body, actor = user) => readerRequest(db, actor, action, body);
  const count = table => sql.prepare('SELECT count(*) AS n FROM ' + table).get().n;
  function effects(receipts, changes) {
    assert.equal(count('operation_receipts'), receipts);
    assert.equal(count('rate_limit_charges'), changes);
    assert.equal(count('outbox'), changes);
    const events = sql.prepare('SELECT o.*,r.action FROM outbox o JOIN operation_receipts r ON r.result_id=o.resource_id').all();
    assert.equal(events.length, changes);
    for (const event of events) {
      assert.equal(event.kind, 'reader.changed');
      assert.match(event.resource_id, /^[0-9a-f-]{36}$/);
      assert.match(event.action, /^reader\.(setReadingMark|clearReadingMark|createTextAnnotation|deleteTextAnnotation)$/);
      assert.equal(event.revision, createHash('sha256').update('/test/').digest('hex'));
      assert.equal(event.status, 'ready');
      assert.doesNotMatch(JSON.stringify(event), /synthetic-|private|\/test|%74est/i);
    }
    assert.equal(sql.prepare("SELECT count(*) AS n FROM rate_limit_charges WHERE name='readerWrites'").get().n, changes);
  }
  return { sql, time, call, effects, count };
}

test('mark updates preserve the original identity and creation time, replay reads the latest state', async t => {
  const { sql, time, call, effects } = fixture(t);
  const row = () => sql.prepare('SELECT * FROM reading_marks').get();
  assert.deepEqual(await call('getReadingMark', page), status(null));
  assert.deepEqual(await call('setReadingMark', mark(1)), status('later', true));
  const first = row();
  time.now += 12;
  assert.deepEqual(await call('setReadingMark', { ...mark(2), pathname: '/test/', title: 'Private title' }), status('later'));
  assert.deepEqual(row(), first);
  assert.deepEqual(await call('getReadingMark', page, other), status(null));
  assert.deepEqual(await call('getReadingMark', page, { ...user, sid: 'new' }), status('later'));
  assert.deepEqual(await call('setReadingMark', { ...mark(3), title: 'Revised' }), status('later', true));
  assert.equal(row().title, 'Revised');
  assert.equal(row().id, first.id);
  assert.equal(row().creation_time, first.creation_time);
  assert.equal(row().updated_at, time.now);
  assert.deepEqual(await call('setReadingMark', mark(4, 'read')), status('read', true));
  assert.deepEqual(await call('setReadingMark', mark(2)), status('read'));
  await rejected(call('setReadingMark', mark(1, 'studied')), 'REQUEST_CONFLICT');
  assert.deepEqual(await call('clearReadingMark', { ...key(5), ...page }), status(null, true));
  assert.deepEqual(await call('clearReadingMark', { ...key(6), ...page }), status(null));
  assert.deepEqual(await call('setReadingMark', mark(1)), status(null));
  assert.equal(row(), undefined);
  assert.deepEqual(await call('setReadingMark', mark(7, 'skimmed')), status('skimmed', true));
  assert.deepEqual(await call('clearReadingMark', { ...key(6), ...page }), status('skimmed'));
  effects(7, 5);
});

test('mark pagination binds the filter, account and endpoint while preserving fractional ties', async t => {
  const { sql, call, time } = fixture(t);
  const insert = sql.prepare('INSERT INTO reading_marks VALUES (?,?,?,?,?,?,?)');
  for (const [id, fraction, status] of [['a', 0.125, 'read'], ['b', 0.125, 'read'], ['c', 0.5, 'read'], ['d', 0.75, 'later']]) {
    insert.run(id, time.now + fraction, user.owner, '/' + id + '/', id, time.now, status);
  }
  insert.run('e', time.now, other.owner, '/other/', 'other', time.now, 'read');
  const first = await call('listReadingMarks', { limit: 2, status: 'read', cursor: null });
  assert.deepEqual(first.data.items, ['c','b'].map(id => ({
    pathname: '/' + id + '/', title: id, status: 'read', updatedAt: time.now,
  })));
  const { cursor } = first.data;
  assert.equal(typeof cursor, 'string');
  await rejected(call('listReadingMarks', {limit: 2, cursor}));
  await rejected(call('listReadingMarks', {limit: 2, cursor, status: 'read'}, other));
  await rejected(call('listTextAnnotations', {limit: 2, cursor}));
  await rejected(call('listReadingMarks', {limit: 2, cursor: cursor.slice(1), status: 'read'}));
  sql.exec("DELETE FROM reading_marks WHERE id='b'");
  const next = await call('listReadingMarks', { limit: 1, status: 'read', cursor });
  assert.deepEqual(next.data, { items: [{pathname: '/a/', title: 'a', status: 'read', updatedAt: time.now}], cursor: null });
  assert.deepEqual((await call('listReadingMarks', {limit: 50})).data.items.map(i => i.title), ['d', 'c', 'a']);
});

test('highlights ignore titles and note differences for deduplication, notes compare normalized content and context', async t => {
  const { call, time, effects } = fixture(t);
  const add = (n, extra) => call('createTextAnnotation', create(n, extra));
  const first = await add(1, { note: ' first ' });
  assert.equal(first.changed, true);
  time.now++;
  assert.deepEqual(await add(2, {title: 'Other', note: 'second'}), {data: first.data, changed: false});
  const note = await add(3, {type: 'note', note: '  hi\nthere  '});
  assert.deepEqual(await add(4, {type: 'note', note: 'hi\nthere'}), {data: note.data, changed: false});
  const empty = await add(5, {type: 'note', note: '  '});
  assert.deepEqual(await add(6, {type: 'note'}), {data: empty.data, changed: false});
  assert.equal((await add(7, {prefix: '<'})).changed, true);
  assert.equal((await add(8, {suffix: '>'})).changed, true);
  const { data: { items } } = await call('listPageTextAnnotations', page);
  assert.equal(items.length, 5);
  assert.deepEqual(items[0], { id: first.data.id, pathname: '/test/', title: 'Private title', type: 'highlight',
    quote: 'Private text', prefix: ' < ', suffix: ' > ', note: 'first', updatedAt: time.now - 1 });
  assert.equal(items.find(row => row.id === empty.data.id).note, null);
  const filtered = await call('listTextAnnotations', {type: 'note', limit: 50});
  assert.deepEqual(filtered.data.items.map(i => i.note).sort(), ['hi\nthere', null]);
  assert.deepEqual(await call('listPageTextAnnotations', page, other), {data:{items:[]}, changed:false});
  effects(8, 5);
});

test('late creation and deletion retries never restore deleted annotations or affect other accounts', async t => {
  const { call, count, effects } = fixture(t);
  const { data: { id } } = await call('createTextAnnotation', create(1));
  await call('createTextAnnotation', create(2));
  await rejected(call('deleteTextAnnotation', remove(3, id), other));
  await rejected(call('deleteTextAnnotation', remove(3, 'missing')));
  assert.equal(count('text_annotations'), 1);
  const deletion = await call('deleteTextAnnotation', remove(3, id));
  assert.deepEqual(deletion, { data: { deleted: true }, changed: true });
  assert.deepEqual(await call('deleteTextAnnotation', remove(3, id)), {data: deletion.data, changed: false});
  await rejected(call('deleteTextAnnotation', remove(4, id)));
  await rejected(call('deleteTextAnnotation', remove(3, 'different')), 'REQUEST_CONFLICT');
  for (const n of [1, 2]) {
    assert.deepEqual(await call('createTextAnnotation', create(n)), {data: {id}, changed: false});
    await rejected(call('createTextAnnotation', create(n, { quote: 'different' })), 'REQUEST_CONFLICT');
  }
  assert.equal(count('text_annotations'), 0);
  const replacement = await call('createTextAnnotation', create(5));
  assert.notEqual(replacement.data.id, id);
  assert.deepEqual(await call('deleteTextAnnotation', remove(3, id)), {data: deletion.data, changed: false});
  assert.equal(count('text_annotations'), 1);
  effects(4, 3);
});

test('only the newest 200 raw rows form the page and match window, while all older visible rows remain pageable', async t => {
  const { sql, call, count, effects } = fixture(t);
  const insert = sql.prepare('INSERT INTO text_annotations VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
  for (let i = 1; i <= 201; i++) {
    insert.run('legacy-' + i, i + 0.25, user.owner, '/test/', 'old', i === 201 ? 'underline' : 'highlight',
      'quote-' + i, ' < ', ' > ', null, i, i);
  }
  const visible = (await call('listPageTextAnnotations', page)).data.items;
  assert.equal(visible.length, 199);
  assert.equal(visible[0].id, 'legacy-2');
  assert.equal(visible.at(-1).id, 'legacy-200');
  const first = (await call('listTextAnnotations', {limit: 1})).data;
  assert.deepEqual(first.items, []);
  assert.equal(typeof first.cursor, 'string');
  await rejected(call('listTextAnnotations', {limit: 5, type: 'highlight', cursor: first.cursor}));
  let { cursor } = first;
  const history = [];
  while (cursor) {
    const { data } = await call('listTextAnnotations', {limit: 50, cursor});
    history.push(...data.items.map(i => i.id));
    cursor = data.cursor;
    assert.ok(history.length <= 200);
  }
  assert.equal(new Set(history).size, 200);
  assert.equal(history.at(-1), 'legacy-1');
  assert.deepEqual((await call('listTextAnnotations', {limit: 10, type:'underline'})).data, { items: [], cursor: null });
  assert.deepEqual(await call('createTextAnnotation', create(1, {quote:'quote-2'})),
    {data: {id: 'legacy-2'}, changed: false});
  assert.equal((await call('createTextAnnotation', create(2, {quote:'quote-1'}))).changed, true);
  assert.equal(count('text_annotations'), 202);
  effects(2, 1);
});

test('overlapping requests share one annotation and only one deletion is charged', async t => {
  const { call, effects } = fixture(t);
  const writes = await Promise.all(Array.from({length: 20}, (_, i) => call('createTextAnnotation', create(i % 10))));
  assert.equal(writes.filter(row => row.changed).length, 1);
  assert.equal(new Set(writes.map(row => row.data.id)).size, 1);
  const deletions = await Promise.all(Array.from({length: 4}, () =>
    call('deleteTextAnnotation', remove(77, writes[0].data.id))));
  assert.equal(deletions.filter(row => row.changed).length, 1);
  assert.equal(deletions.filter(row => row.data.deleted).length, 4);
  effects(11, 2);
});

test('quota and late database failures roll back the receipt, outbox and all business state', async t => {
  const { sql, call, effects, count } = fixture(t);
  sql.prepare("INSERT INTO rate_limits VALUES ('readerWrites',?,1,?)").run(user.owner, Date.now());
  await call('setReadingMark', mark(1));
  await rejected(call('createTextAnnotation', create(2)), 'RATE_LIMITED');
  assert.deepEqual(await call('setReadingMark', mark(3)), status('later'));
  await rejected(call('clearReadingMark', {...page, ...key(4)}), 'RATE_LIMITED');
  assert.equal(count('reading_marks'), 1);
  effects(2, 1);
  sql.exec("UPDATE rate_limits SET value=2; CREATE TRIGGER fail BEFORE INSERT ON text_annotations BEGIN SELECT RAISE(ABORT,'FAILED_WRITE'); END");
  await assert.rejects(call('createTextAnnotation', create(2)), /FAILED_WRITE/);
  effects(2, 1);
  assert.equal(sql.prepare('SELECT value FROM rate_limits').get().value, 2);
  sql.exec('DROP TRIGGER fail');
  assert.equal((await call('createTextAnnotation', create(2))).changed, true);
  effects(3, 2);
});

test('strict field, identity, cursor, enum and UTF-16 text bounds match the reader contract', async t => {
  const { call, effects } = fixture(t);
  for (const actor of [null, {...user, owner:''}, {...user, expiresAt: Date.now()}]) {
    await rejected(call('getReadingMark', page, actor), 'UNAUTHENTICATED');
  }
  for (const [action, body] of [
    ['unknown', page], ['getReadingMark', { ...page, owner: other.owner }], ['setReadingMark', mark(1, 'no')],
    ['clearReadingMark', page], ['clearReadingMark', mark(1)], ['deleteTextAnnotation', remove(1, '../bad')],
    ['listPageTextAnnotations', {pathname: '//bad'}], ['listReadingMarks', {limit: 51}],
    ['listReadingMarks', {limit: 1, type: 'note'}], ['listReadingMarks', {limit: 1, status: null}],
    ['listTextAnnotations', {limit: 0}], ['listTextAnnotations', {limit: 1.5}],
    ['listTextAnnotations', {limit: 1, type: 'other'}], ['listTextAnnotations', {limit: 1, cursor: '!!!'}],
    ['listTextAnnotations', {limit: 1, cursor: undefined}], ['listTextAnnotations', {limit: 1, cursor: btoa('[]')}],
  ]) await rejected(call(action, body));
  for (const bad of [
    {type:'underline'}, {type:'other'}, {quote:'   '}, {quote:'🌐'.repeat(1000) + '!'}, {note:'x'.repeat(4001)},
    {prefix:'x'.repeat(81)}, {suffix:'x'.repeat(81)}, {title:''}, {pathname:'/%2f'}, {note:null},
    {quote:'one\u007ftwo'}, {prefix:'\ud800'}, {suffix:'\u0000'}, {note:'x\u000bprivate'},
    {requestId:'x'.repeat(15)}, {requestId:'x'.repeat(101)}, {owner:'other'}, {updatedAt: 123},
  ]) await rejected(call('createTextAnnotation', create(1, bad)));
  effects(0, 0);
  const max = {type:'note', quote:'🌐'.repeat(1000), prefix:'\n'.repeat(80), suffix:'x'.repeat(80), note:'x'.repeat(4000)};
  assert.equal((await call('createTextAnnotation', create(1, max))).changed, true);
  effects(1, 1);
});
