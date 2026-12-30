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
const validator = moduleUrl(source('worker/lib/image-format.ts'));
const { attachmentUrl, listAttachmentImages, prepareAttachmentBindings, prepareCommentImageRetirement, readAttachment } =
  await import(moduleUrl(source('worker/lib/attachment-access.ts').replace('./image-format', validator)));

const member = { owner: 'fixture-owner', sid: 'a', isAdmin: false, ready: true, expiresAt: Date.now() + 600_000 };
const viewer = { ...member, owner: 'fixture-viewer', sid: 'b' };
const admin = { ...member, owner: 'fixture-admin', sid: 'c', isAdmin: true };
const comment = { purpose: 'comment', commentId: 'post-1' };
const message = { purpose: 'consultation', threadId: 'thread-1', messageId: 'message-1' };
const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
const hash = body => createHash('sha256').update(body).digest('hex');
const clock = Date.now() - 60_000;
const expired = clock - 86_400_000;

function fixture(t) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  sql.exec('PRAGMA foreign_keys=ON');
  for (const name of readdirSync(new URL('../migrations/', import.meta.url)).filter(s => s.endsWith('.sql')).sort()) {
    sql.exec(source('migrations/' + name));
  }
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
            run: () => stmt.run(...values),
          };
        },
      };
    },
    async batch(statements) {
      sql.exec('BEGIN');
      try {
        statements.forEach(stmt => stmt.run());
        sql.exec('COMMIT');
      } catch (error) {
        sql.exec('ROLLBACK');
        throw error;
      }
    },
  };
  const files = new Map();
  const bucket = {
    reads: 0,
    async get(key) {
      bucket.reads++;
      const file = files.get(key);
      if (!file) return null;
      return { size: file.size, httpMetadata: file.httpMetadata, body: { async cancel() {} },
        arrayBuffer: async () => {
          file.onRead?.();
          return Uint8Array.from(file.bytes).buffer;
        },
      };
    },
  };
  function image(id, options = {}) {
    const { purpose = 'comment', user = member, created = clock, state = 'ready', contentType = 'image/gif',
      bytes = gif, source, kind = 'image', digest = hash(bytes) } = options;
    const storageId = source ? 'storage-' + id : null;
    const key = source ? 'snapshot/batch/' + hash(JSON.stringify([source, storageId])) : 'uploads/' + id;
    const file = { size: bytes.length, bytes, httpMetadata: source ? undefined : { contentType } };
    files.set(key, file);
    if (source) {
      sql.prepare('INSERT INTO attachment_sources VALUES(?,?,?,?,?,?,?,?)')
        .run(source, storageId, key, digest, bytes.length, null, kind, kind === 'shared' ? 2 : 1);
    } else {
      sql.prepare('INSERT INTO attachment_uploads VALUES(?,?,?,?,?,?,?,?,?,NULL,?)')
        .run(id, user.owner, purpose, 'request-' + id, key, digest, bytes.length, contentType, created, state);
    }
    sql.prepare('INSERT INTO comment_images VALUES(?,?,?,?,?,?,?,?,?,?,NULL,NULL,NULL)')
      .run(id, created + 0.25, user.owner, storageId, key, digest, contentType, bytes.length, purpose, created);
    return file;
  }
  function thread(owner = member, id = message.threadId, status = 'waiting') {
    sql.prepare('INSERT INTO consultation_threads VALUES(?,?,?,?,?,?,?,?)')
      .run(id, clock, owner.owner, 'Synthetic', status, clock, clock, 'request-' + id);
  }
  function parent(target, ids, user = member, sender = user.isAdmin ? 'author' : 'member') {
    const list = JSON.stringify(ids);
    return target.purpose === 'comment'
      ? db.prepare(`INSERT INTO comments (id,creation_time,owner,pathname,author_name,body,created_at,image_ids)
          VALUES (?,?,?,'/test/','Example','Synthetic',?,?)`).bind(target.commentId, clock, user.owner, clock, list)
      : db.prepare('INSERT INTO consultation_messages VALUES(?,?,?,?,?,?,?,?,?)')
        .bind(target.messageId, clock, target.threadId, sender, 'Synthetic', clock, 'request-' + target.messageId,
          user.owner, list);
  }
  const prepare = (target, ids, user = member) => prepareAttachmentBindings(db, bucket, user, target, ids);
  const commit = async (target, ids, user = member, sender) =>
    db.batch([parent(target, ids, user, sender), ...await prepare(target, ids, user)]);
  const read = (id, user = member, purpose = 'comment') => readAttachment(db, bucket, user, purpose, id);
  const list = (target, user = member) => listAttachmentImages(db, user, target);
  return { db, bucket, sql, image, thread, parent, prepare, commit, read, list, files };
}

async function denied(promise) {
  const res = await promise;
  assert.equal(res.status, 404);
  assert.equal(res.body, null);
  assert.equal(res.headers.get('cache-control'), 'private, no-store');
}
async function shown(promise) {
  const response = await promise;
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'image/gif');
  assert.equal(response.headers.get('content-length'), String(gif.length));
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.equal(response.headers.get('cross-origin-resource-policy'), 'same-origin');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.doesNotMatch(JSON.stringify([...response.headers]), /etag|uploads|snapshot|fixture|location|allow-origin/i);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), gif);
}

test('pending images are private to the uploader and require a verified source or a ready ledger', async t => {
  const { image, bucket, read, prepare } = fixture(t);
  image('fresh');
  image('old', { source: 'root', created: expired });
  image('agent', { source: 'agent' });
  image('orphan', { source: 'root', kind: 'orphan' });
  for (const state of ['staging', 'retired', 'purging', 'removed', 'aborting', 'aborted']) image(state, { state });
  await denied(read('fresh', viewer));
  await denied(read('fresh', admin));
  await denied(read('fresh', member, 'consultation'));
  await denied(read('fresh', null));
  await denied(read('fresh', { ...member, expiresAt: clock }));
  await denied(read('fresh?secret'));
  for (const id of ['old', 'agent', 'orphan', 'staging', 'retired', 'purging', 'removed', 'aborting', 'aborted']) {
    await denied(read(id));
    await assert.rejects(prepare(comment, [id]), /INVALID_ATTACHMENT/);
  }
  assert.equal(bucket.reads, 0);
  await shown(read('fresh'));
});

test('a bound comment uses the ordered IDs, hides private keys and becomes unreadable on soft deletion', async t => {
  const { image, commit, list, read, sql } = fixture(t);
  image('a');
  image('b', { source: 'root' });
  image('c', { source: 'root', kind: 'shared' });
  image('d');
  const order = ['c', 'd', 'b', 'a'];
  await commit(comment, order);
  assert.deepEqual(await list(comment, viewer), order.map(id => ({
    id, url: '/api/v1/attachments/comment/' + id, contentType: 'image/gif', size: gif.length,
  })));
  assert.deepEqual(await list(comment, null), []);
  for (const id of order) await shown(read(id, viewer));
  await denied(read('b', viewer, 'consultation'));
  await assert.rejects(commit({ ...comment, commentId: 'post-2' }, ['c']), /INVALID_ATTACHMENT/);
  sql.exec("UPDATE comments SET image_ids='[\"b\",\"b\"]'");
  await denied(read('c'));
  await denied(read('b'));
  sql.prepare('UPDATE comments SET image_ids=?,deleted_at=?').run(JSON.stringify(order), clock + 1);
  await denied(read('a'));
  await denied(read('b', admin));
  assert.deepEqual(await list(comment, viewer), []);
  assert.throws(() => attachmentUrl('comment', '../other'), /INVALID_INPUT/);
  assert.throws(() => attachmentUrl('unknown', 'a'), /INVALID_INPUT/);
});

test('old bound images outlive the upload window while stale or unrelated mappings cannot authorize them', async t => {
  const { image, sql, parent, read, list, bucket } = fixture(t);
  image('photo', { source: 'root', created: expired });
  parent(comment, ['photo']).run();
  sql.prepare('UPDATE comment_images SET comment_id=?').run(comment.commentId);
  await shown(read('photo', viewer));
  const reads = bucket.reads;
  sql.exec("UPDATE attachment_sources SET source_group='agent'");
  await denied(read('photo', viewer));
  sql.exec("UPDATE attachment_sources SET source_group='root', content_type='image/png'");
  await denied(read('photo', viewer));
  sql.exec("UPDATE attachment_sources SET content_type='image/gif', references_count=0");
  await denied(read('photo', viewer));
  assert.deepEqual(await list(comment, member), []);
  assert.equal(bucket.reads, reads);
});

test('thread owner and author can read both sides even after close, with no access by other members', async t => {
  const { image, thread, commit, list, read, sql, bucket } = fixture(t);
  thread();
  image('member', message);
  image('author', { ...message, user: admin });
  const reply = { ...message, messageId: 'answer' };
  await commit(message, ['member']);
  await commit(reply, ['author'], admin);
  sql.exec("UPDATE consultation_threads SET status='closed'");
  const reads = bucket.reads;
  for (const id of ['author', 'member']) {
    await denied(read(id, viewer, 'consultation'));
    await denied(read(id, { ...viewer, ready: false, isAdmin: true }, 'consultation'));
    await denied(read(id, member, 'comment'));
  }
  assert.equal(bucket.reads, reads);
  for (const id of ['author', 'member']) {
    await shown(read(id, member, 'consultation'));
    await shown(read(id, admin, 'consultation'));
  }
  assert.deepEqual(await list(reply, viewer), []);
  assert.equal((await list(reply))[0].url, '/api/v1/attachments/consultation/author');
  assert.equal((await list(message, admin))[0].id, 'member');
  sql.exec("UPDATE consultation_messages SET image_ids='[]'");
  await denied(read('member', member, 'consultation'));
  await denied(read('author', admin, 'consultation'));
});

test('binding checks purpose, uploader, shape, and authorization before loading any bytes', async t => {
  const { image, bucket, prepare } = fixture(t);
  image('x');
  for (const ids of [['x', 'x'], ['x', 'a', 'b', 'c', 'd'], ['../a'], Array(1), ['']]) {
    await assert.rejects(prepare(comment, ids), /INVALID_INPUT/);
  }
  await assert.rejects(prepare(comment, ['x'], viewer), /INVALID_ATTACHMENT/);
  await assert.rejects(prepare(message, ['x']), /INVALID_ATTACHMENT/);
  await assert.rejects(prepare(comment, ['x'], { ...member, expiresAt: 0 }), /UNAUTHENTICATED/);
  assert.equal(bucket.reads, 0);
});

test('a wrong parent or conflicting claim rolls back the entire D1 operation', async t => {
  const { db, sql, image, parent, prepare, commit, list } = fixture(t);
  image('x');
  image('y');
  const bind = await prepare(comment, ['x', 'y']);
  for (const row of [parent(comment, ['y', 'x']), parent(comment, ['x']), parent(comment, ['x', 'y'], viewer)]) {
    await assert.rejects(db.batch([row, ...bind]), /constraint/i);
  }
  assert.equal(sql.prepare('SELECT count(*) AS n FROM comments').get().n, 0);
  await commit({ ...comment, commentId: 'other' }, ['y']);
  await assert.rejects(db.batch([parent(comment, ['x', 'y']), ...bind]), /constraint/i);
  assert.equal(sql.prepare("SELECT comment_id AS id FROM comment_images WHERE id='x'").get().id, null);
  assert.deepEqual(await list(comment), []);
});

test('ownership, sender and open thread are checked inside the consultation write transaction', async t => {
  const { sql, image, thread, commit } = fixture(t);
  thread();
  image('x', message);
  image('y', { ...message, user: viewer });
  await assert.rejects(commit(message, ['y'], viewer), /constraint/i);
  await assert.rejects(commit(message, ['y'], viewer, 'author'), /constraint/i);
  sql.exec("UPDATE consultation_threads SET status='closed'");
  await assert.rejects(commit(message, ['x']), /constraint/i);
  assert.equal(sql.prepare('SELECT count(*) AS n FROM consultation_messages').get().n, 0);
});

test('a collector claim or metadata change between R2 verification and commit prevents binding', async t => {
  const { sql, db, image, parent, prepare, read } = fixture(t);
  image('x');
  const bind = await prepare(comment, ['x']);
  sql.exec("UPDATE attachment_uploads SET state='purging'");
  await assert.rejects(db.batch([parent(comment, ['x']), ...bind]), /constraint/i);
  await denied(read('x'));
  sql.exec("UPDATE attachment_uploads SET state='ready',created_at=0; UPDATE comment_images SET created_at=0");
  await assert.rejects(db.batch([parent(comment, ['x']), ...bind]), /constraint/i);
  assert.equal(sql.prepare('SELECT count(*) AS n FROM comments').get().n, 0);
});

test('missing objects and mismatched SHA, length, signatures or metadata never yield a partial response', async t => {
  const { image, read, files, bucket, prepare } = fixture(t);
  image('missing');
  files.delete('uploads/missing');
  image('digest', { digest: '0'.repeat(64) });
  image('mime').httpMetadata = { contentType: 'image/png' };
  image('signature', { bytes: Buffer.from('GIF89a forged content') });
  image('size').size++;
  image('short').bytes = gif.subarray(1);
  for (const id of ['missing', 'digest', 'mime', 'signature', 'size', 'short']) {
    await assert.rejects(read(id), /^Error: UNAVAILABLE$/);
    await assert.rejects(prepare(comment, [id]), /^Error: UNAVAILABLE$/);
  }
  bucket.get = async () => { throw Error('synthetic sensitive object key'); };
  await assert.rejects(read('digest'), /^Error: UNAVAILABLE$/);
});

test('authorization is rechecked after a concurrent deletion or retirement during R2 retrieval', async t => {
  const { image, commit, read, sql } = fixture(t);
  const bound = image('x');
  await commit(comment, ['x']);
  bound.onRead = () => sql.exec('UPDATE comments SET deleted_at=1000');
  await denied(read('x', viewer));
  const pending = image('y');
  pending.onRead = () => sql.exec("UPDATE attachment_uploads SET state='retired' WHERE id='y'");
  await denied(read('y'));
  const upload = image('z');
  const old = Date.now();
  const time = t.mock.method(Date, 'now', () => old);
  upload.onRead = () => time.mock.mockImplementation(() => old + 86_400_000);
  await denied(read('z', { ...member, expiresAt: old + 2 * 86_400_000 }));
});

test('soft delete retires only unreferenced new images, keeps the archive intact and can be retried', async t => {
  const { image, commit, read, sql, db, files, thread, parent } = fixture(t);
  image('first');
  image('old', { source: 'root' });
  image('second');
  image('third');
  await commit(comment, ['first', 'old', 'second', 'third']);
  const states = () => sql.prepare('SELECT id,state FROM attachment_uploads ORDER BY id')
    .all().map(({ id, state }) => [id, state]);
  const retirement = () => prepareCommentImageRetirement(db, comment.commentId);
  const original = states();
  await db.batch(retirement());
  assert.deepEqual(states(), original);
  thread();
  // Preserve ambiguous references for review, even when another row has an
  // invalid one-way link to this image.
  await db.batch([
    parent({ ...comment, commentId: 'other' }, ['second']),
    parent(message, ['third']),
    db.prepare('UPDATE comments SET deleted_at=? WHERE id=?').bind(clock, comment.commentId),
    ...retirement(),
  ]);
  assert.deepEqual(states(), original);
  await denied(read('old', viewer));
  const redact = () => db.prepare("UPDATE comments SET image_ids='[]',body='' WHERE id=?").bind(comment.commentId);
  await assert.rejects(db.batch([redact(), ...retirement(), parent(comment, [])]));
  assert.deepEqual(states(), original);
  await db.batch([redact(), ...retirement()]);
  assert.deepEqual(states(), [['first', 'retired'], ['second', 'ready'], ['third', 'ready']]);
  assert.equal(sql.prepare('SELECT count(*) AS n FROM comment_images').get().n, 3);
  sql.exec("UPDATE comments SET image_ids=NULL; UPDATE consultation_messages SET image_ids=NULL");
  await db.batch(retirement());
  await db.batch(retirement());
  assert.deepEqual(states(), [['first', 'retired'], ['second', 'retired'], ['third', 'retired']]);
  assert.equal(sql.prepare('SELECT count(*) AS n FROM comment_images').get().n, 1);
  assert.equal(sql.prepare('SELECT id FROM comment_images').get().id, 'old');
  assert.equal(sql.prepare('SELECT count(*) AS n FROM attachment_sources').get().n, 1);
  assert.equal(files.size, 4);
  for (const id of ['first', 'second', 'third', 'old']) await denied(read(id));
});
