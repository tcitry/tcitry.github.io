import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import ts from 'typescript';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const schema = read('migrations/0002_application.sql');
const snake = name => name.replace(/[A-Z]/g, c => '_' + c.toLowerCase());

function setup(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(schema);
  return db;
}

// Check coverage against the actual schema, including the shared pageFields.
function sourceTables() {
  const file = ts.createSourceFile('schema.ts', read('convex/schema.ts'), ts.ScriptTarget.Latest, true);
  const declarations = new Map();
  for (const node of file.statements.filter(ts.isVariableStatement)) {
    for (const item of node.declarationList.declarations) declarations.set(item.name.getText(), item.initializer);
  }
  function fields(node) {
    if (ts.isIdentifier(node)) node = declarations.get(node.text);
    assert.ok(ts.isObjectLiteralExpression(node));
    return node.properties.flatMap(p => {
      if (ts.isSpreadAssignment(p)) return fields(p.expression);
      assert.ok(ts.isPropertyAssignment(p));
      return [[snake(p.name.text), !p.initializer.getText().startsWith('v.optional(')]];
    });
  }
  const source = file.statements.find(ts.isExportAssignment).expression.arguments[0];
  return source.properties.map(prop => {
    let call = prop.initializer;
    while (call.expression.getText() !== 'defineTable') call = call.expression.expression;
    return [snake(prop.name.text), fields(call.arguments[0])];
  });
}

test('all 19 application tables are STRICT, with every source field and optionality accounted for', t => {
  const db = setup(t);
  const tables = sourceTables().filter(([name]) => name !== 'migration_barrier');
  assert.equal(tables.length, 19);
  const actual = db.prepare('PRAGMA table_list').all().filter(row => !row.name.startsWith('sqlite_'));
  assert.deepEqual(actual.map(r => r.name).sort(), tables.map(([name]) => name).sort());
  assert.ok(actual.every(r => r.strict === 1));
  for (const [table, fields] of tables) {
    const columns = db.prepare('PRAGMA table_info(' + table + ')').all();
    const byName = new Map(columns.map(row => [row.name, row]));
    assert.equal(byName.get('id').pk, 1, table);
    assert.equal(byName.get('id').type, 'TEXT', table);
    assert.equal(byName.get('creation_time').type, 'REAL', table);
    assert.equal(byName.get('creation_time').notnull, 1, table);
    for (const [name, required] of fields) {
      const column = byName.get(name);
      assert.ok(column, table + '.' + name);
      // Only historical images have storage_id. All images require an R2 object.
      const nullableStorage = table === 'comment_images' && name === 'storage_id';
      assert.equal(column.notnull, Number(required && !nullableStorage), table + '.' + name);
      if (name.endsWith('_at') || name === 'expires') assert.equal(column.type, 'INTEGER');
    }
  }
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

// Synthetic export in the shape of giscusImport.test.ts after comments.remove.
// No deleted text, credentials or real production identifiers.
const page = '/posts/example/';
const ms = 1_700_000_000_000;
const deleted = {
  _id: 'legacy-parent', _creationTime: ms + 0.125, pathname: page, createdAt: ms,
  importSource: 'github_discussion', owner: 'github:user:11', authorName: '', body: '',
  externalId: '1000', sourceDiscussionNumber: 149, githubLogin: 'fixture', githubUserId: 11,
  sourceUrl: 'https://example.invalid/discussions/149#discussioncomment-1000',
  deletedAt: ms + 100, imageIds: [], likeCount: 0,
};
const reply = {
  _id: 'legacy-reply', _creationTime: ms + 0.25, pathname: page, createdAt: ms + 1,
  owner: 'member', authorName: 'Reader', body: 'A reply', parentId: deleted._id,
};

function insertComment(db, {_id, _creationTime, imageIds, ...rest}) {
  const row = {id: _id, creationTime: _creationTime, ...rest};
  if (imageIds !== undefined) row.imageIds = JSON.stringify(imageIds);
  const keys = Object.keys(row).map(snake);
  db.prepare('INSERT INTO comments (' + keys.join(',') + ') VALUES (' + keys.map(() => '?').join(',') + ')')
    .run(...Object.values(row));
}

test('restore a redacted parent with its earlier reply and historical like without generating side effects', t => {
  const db = setup(t);
  const {deletedAt, ...placeholder} = deleted;
  db.exec('BEGIN');
  insertComment(db, placeholder);
  insertComment(db, reply);
  db.prepare('UPDATE comments SET deleted_at = ? WHERE id = ?').run(deletedAt, deleted._id);
  db.prepare('INSERT INTO comment_likes (id,creation_time,comment_id,owner) VALUES (?,?,?,?)')
    .run('like', ms + 1, deleted._id, 'another');
  db.exec('COMMIT');

  const parent = db.prepare(`SELECT p.* FROM comments c JOIN comments p
    ON c.parent_id = p.id AND c.pathname = p.pathname WHERE c.id = ?`).get(reply._id);
  assert.deepEqual({...parent}, {
    id: deleted._id, creation_time: deleted._creationTime, created_at: ms, deleted_at: deletedAt,
    owner: deleted.owner, author_name: '', body: '', article_title: null, parent_id: null,
    pathname: page, image_ids: '[]', author_image_url: null, like_count: 0,
    import_source: deleted.importSource, external_id: deleted.externalId,
    source_discussion_number: 149, github_login: 'fixture', github_user_id: 11, source_url: deleted.sourceUrl,
  });
  assert.deepEqual(db.prepare('SELECT id FROM comments WHERE deleted_at IS NULL').all().map(r => r.id), [reply._id]);
  assert.equal(db.prepare('SELECT image_ids FROM comments WHERE id = ?').get(reply._id).image_ids, null);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  for (const table of ['comment_stats', 'notifications', 'email_preferences', 'email_send_log', 'email_thread_throttle']) {
    assert.equal(db.prepare('SELECT COUNT(*) n FROM ' + table).get().n, 0, table);
  }
  assert.throws(() => insertComment(db, {...reply, _id: 'new'}), /parent unavailable/);
  assert.throws(() => db.exec('UPDATE comments SET deleted_at = NULL'), /has been deleted/);
  assert.throws(() => db.exec(`INSERT OR REPLACE INTO comments
    (id, creation_time, owner, pathname, author_name, body, created_at)
    SELECT id, creation_time, owner, pathname, 'Reader', 'new', created_at FROM comments
    WHERE deleted_at IS NOT NULL`), /already exists/);
  assert.throws(() => db.exec('DELETE FROM comments WHERE deleted_at IS NOT NULL'), /FOREIGN KEY/);
});

test('comments reject dangling, cross-page and self references, reparenting and duplicate import IDs', t => {
  const db = setup(t);
  assert.throws(() => insertComment(db, reply), /parent unavailable/);
  assert.throws(() => insertComment(db, {...reply, parentId: reply._id}), /parent unavailable/);
  const {deletedAt, ...root} = deleted;
  insertComment(db, root);
  assert.throws(() => insertComment(db, {...reply, pathname: '/posts/other/'}), /parent unavailable/);
  insertComment(db, reply);
  assert.throws(() => db.exec('UPDATE comments SET parent_id = NULL'), /immutable/);
  assert.throws(() => db.exec("UPDATE comments SET pathname = '/posts/other/'"), /immutable/);
  assert.throws(() => insertComment(db, {...root, _id: 'duplicate'}), /external_id already exists/);
  assert.throws(() => insertComment(db, {...reply, _id: 'too-many', imageIds: ['1','2','3','4','5']}), /CHECK/);
  assert.throws(() => db.exec("UPDATE comments SET image_ids = '{}'"), /CHECK/);
});

test('stable pagination keeps same-millisecond and identical creation timestamps distinct', t => {
  const db = setup(t);
  const put = db.prepare('INSERT INTO bookmarks (id,creation_time,owner,pathname,title,updated_at) VALUES (?,?,?,?,?,?)');
  for (const [id, fraction] of [['a', 0.125], ['b', 0.25], ['c', 0.25], ['d', 0.125]]) {
    put.run(id, ms + fraction, 'owner', '/' + id, 'Title', ms);
  }
  assert.throws(() => put.run('x', ms, 'owner', '/a', 'Other title', ms), /UNIQUE/);
  assert.throws(() => put.run('x', ms, 'owner', '/x', 'Other title', ms + 0.25), /INTEGER/);
  put.run('x', ms, 'other', '/a', 'Other title', ms);
  const next = db.prepare(`SELECT id, updated_at, creation_time FROM bookmarks
    WHERE owner = ? AND (updated_at, creation_time, id) < (?, ?, ?)
    ORDER BY updated_at DESC, creation_time DESC, id DESC LIMIT 1`);
  const ids = [];
  let cursor = [ms + 1, 0, ''];
  while (ids.length <= 4) {
    const row = next.get('owner', ...cursor);
    if (!row) break;
    ids.push(row.id);
    cursor = JSON.parse(JSON.stringify([row.updated_at, row.creation_time, row.id]));
  }
  assert.deepEqual(ids, ['c', 'b', 'd', 'a']);
});

test('legacy missing article timestamps sort last, display fallbacks never change the cursor order', t => {
  const db = setup(t);
  const put = db.prepare('INSERT INTO article_likes (id,creation_time,owner,pathname,created_at) VALUES (?,?,?,?,?)');
  put.run('a', ms, 'reader', '/a', ms);
  put.run('b', ms + 2.5, 'reader', '/b', null);
  put.run('c', ms + 2.5, 'reader', '/c', null);
  assert.throws(() => put.run('dup', ms, 'reader', '/b', ms), /UNIQUE/);
  const rows = db.prepare(`SELECT id, COALESCE(created_at,creation_time) AS display_time
    FROM article_likes WHERE owner = ? ORDER BY created_at DESC, creation_time DESC, id DESC`).all('reader');
  assert.deepEqual(rows.map(r => [r.id, r.display_time]), [['a', ms], ['c', ms + 2.5], ['b', ms + 2.5]]);
  const last = db.prepare(`SELECT id FROM article_likes WHERE owner = ? AND created_at IS NULL
    AND (creation_time,id) < (?,?) ORDER BY creation_time DESC, id DESC`).get('reader', ms + 2.5, 'c');
  assert.equal(last.id, 'b');
});

test('consultation requests are scoped to the sender and images require matching ownership and thread', t => {
  const db = setup(t);
  const open = db.prepare(`INSERT INTO consultation_threads
    (id,creation_time,owner,title,status,created_at,updated_at,request_id) VALUES (?,1,?,'Title','waiting',1,1,?)`);
  open.run('thread-a', 'a', 'request');
  open.run('thread-b', 'b', 'request');
  assert.throws(() => open.run('dup', 'a', 'request'), /UNIQUE/);
  const send = db.prepare(`INSERT INTO consultation_messages
    (id,creation_time,thread_id,sender,content,created_at,request_id,sender_identity,image_ids)
    VALUES (?,1,?,'member','text',1,'request',?,'["pic"]')`);
  send.run('message', 'thread-a', 'a');
  assert.throws(() => send.run('another', 'thread-a', 'a'), /UNIQUE/);
  assert.throws(() => send.run('another', 'missing', 'b'), /FOREIGN KEY/);
  const image = db.prepare(`INSERT INTO comment_images
    (id,creation_time,owner,object_key,sha256,content_type,size,purpose,created_at,thread_id,message_id,storage_id)
    VALUES ('pic',1,?,'private/object',?, 'image/png',32,?,1,?,?,'legacy-file')`);
  const digest = 'a'.repeat(64);
  assert.throws(() => image.run('b', digest, 'consultation', 'thread-a', 'message'), /FOREIGN KEY/);
  assert.throws(() => image.run('a', digest, 'consultation', 'thread-b', 'message'), /FOREIGN KEY/);
  assert.throws(() => image.run('a', digest, 'consultation', 'thread-a', null), /CHECK/);
  assert.throws(() => image.run('a', digest, 'comment', 'thread-a', 'message'), /CHECK/);
  image.run('a', digest, 'consultation', 'thread-a', 'message');
  assert.equal(db.prepare('SELECT storage_id FROM comment_images').get().storage_id, 'legacy-file');
});

test('assistant runs require matching owners, distinct requests and prompts, and a single active run', t => {
  const db = setup(t);
  const conversation = db.prepare(`INSERT INTO assistant_conversations
    (id,creation_time,owner,thread_id,title,created_at,updated_at) VALUES (?,1,'reader',?,'Title',1,1)`);
  conversation.run('one', 'thread-1');
  conversation.run('two', 'thread-2');
  const run = db.prepare(`INSERT INTO assistant_runs
    (id,creation_time,conversation_id,owner,request_id,prompt_message_id,prompt_order,status,sources,created_at,deadline_at)
    VALUES (?,1,'one',?,?,'prompt',?,?,'[]',1,120001)`);
  assert.throws(() => run.run('run', 'other', 'request', 1, 'running'), /FOREIGN KEY/);
  run.run('run', 'reader', 'request', 1, 'running');
  assert.throws(() => run.run('dup', 'reader', 'other', 2, 'queued'), /UNIQUE/);
  assert.throws(() => run.run('dup', 'reader', 'request', 2, 'completed'), /UNIQUE/);
  assert.throws(() => run.run('dup', 'reader', 'other', 1, 'completed'), /UNIQUE/);
  const activate = db.prepare("UPDATE assistant_conversations SET active_run_id = 'run' WHERE id = ?");
  assert.throws(() => activate.run('two'), /FOREIGN KEY/);
  activate.run('one');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('historical email logs retain optional IDs and do not require a live notification', t => {
  const db = setup(t);
  const put = db.prepare(`INSERT INTO email_send_log
    (id,creation_time,notification_id,recipient,email,status,idempotency_key,created_at,legacy_fields)
    VALUES (?,1,?,'reader','fixture@example.invalid','sent',?,1,'{"resendId":"fixture"}')`);
  put.run('a', 'old-notification', 'one');
  assert.throws(() => put.run('b', 'old-notification', 'two'), /UNIQUE/);
  assert.throws(() => put.run('b', null, 'one'), /UNIQUE/);
  put.run('b', null, null);
  put.run('c', null, null);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM notifications').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM email_send_log').get().n, 3);
});

test('representative keyset queries search their composite index without a temporary sort', t => {
  const db = setup(t);
  const updated = 'updated_at';
  const created = 'created_at';
  for (const [table, index, predicate, time] of [
    ['bookmarks', 'owner_time', "owner = 'a'", updated],
    ['reading_marks', 'owner_status', "owner = 'a' AND status = 'read'", updated],
    ['text_annotations', 'page', "owner = 'a' AND pathname = '/'", updated],
    ['text_annotations', 'type', "owner = 'a' AND type = 'highlight'", updated],
    ['comments', 'page', "pathname = '/'", created],
    ['comments', 'admin', 'deleted_at IS NULL', created],
    ['comments', 'owner', "owner = 'a' AND deleted_at IS NULL", created],
    ['article_likes', 'owner', "owner = 'a' AND created_at IS NOT NULL", created],
    ['article_likes', 'admin', 'created_at IS NOT NULL', created],
    ['consultation_threads', 'owner', "owner = 'a'", updated],
    ['consultation_threads', 'inbox', '1', updated],
    ['consultation_messages', 'thread', "thread_id = 'a'", created],
    ['notifications', 'recipient', "recipient = 'a'", created],
    ['email_send_log', 'recipient', "recipient = 'a'", created],
    ['assistant_conversations', 'owner', "owner = 'a'", updated],
    ['assistant_runs', 'time', "conversation_id = 'a'", created],
  ]) {
    const sql = 'EXPLAIN QUERY PLAN SELECT * FROM ' + table + ' WHERE ' + predicate +
      ' AND (' + time + ', creation_time, id) < (?, ?, ?) ORDER BY ' + time + ' DESC, creation_time DESC, id DESC LIMIT 20';
    const plan = db.prepare(sql).all(ms, ms, 'z').map(row => row.detail).join(' ');
    assert.match(plan, new RegExp('SEARCH .* USING (?:COVERING )?INDEX ' + table + '_' + index + ' '));
    assert.doesNotMatch(plan, /TEMP B-TREE/);
  }
});
