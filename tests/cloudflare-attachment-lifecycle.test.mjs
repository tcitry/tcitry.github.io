import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { attachmentOperations } from './fixtures/cloudflare-attachment-pilot.mjs';

const { uploadAttachment, discardAttachment, collectAttachments } = await attachmentOperations();
const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const owner = { owner: 'owner', expiresAt: Number.MAX_SAFE_INTEGER };
const day = 86_400_000;

function setup(t) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  const dir = new URL('../migrations/', import.meta.url);
  for (const name of readdirSync(dir).filter(n => /^000[1-7]_/.test(n)).sort()) {
    sql.exec(readFileSync(new URL(name, dir), 'utf8'));
  }
  sql.exec("INSERT INTO backend_environment VALUES(1,'dev')");
  const single = query => sql.prepare(query).get();
  const state = id => sql.prepare('SELECT state FROM attachment_uploads WHERE id=?').get(id)?.state;
  const db = {
    withSession() { return this; },
    prepare(query) {
      const stmt = sql.prepare(query);
      return { bind(...values) { return {
        query, first: () => stmt.get(...values) ?? null, all: () => ({ results: stmt.all(...values) }),
        run: () => ({ meta: stmt.run(...values) }),
      }; } };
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
  const files = new Map();
  const bucket = {
    async put(key, bytes, options) {
      assert.equal(options.onlyIf.etagDoesNotMatch, '*');
      assert.equal(options.sha256, digest(bytes));
      if (files.has(key)) return null;
      files.set(key, Buffer.from(bytes));
      return {};
    },
    async get(key) {
      const body = files.get(key);
      return body && { size: body.length, arrayBuffer: async () => Uint8Array.from(body).buffer,
        httpMetadata: { contentType:'image/gif' }, body:{ cancel: async () => {} } };
    },
    async delete(key) { files.delete(key); },
  };
  const upload = (key = randomUUID(), body = gif) => uploadAttachment(db,bucket,owner,'comment',
    new Request('https://example.invalid/',{method:'POST',headers:{'x-request-id':key,'content-type':'image/gif'},body}));
  const discard = id => discardAttachment(db, owner, 'comment', id);
  const sweep = (phase = 'maintenance') => collectAttachments(db, bucket, phase);
  const age = (id, ms = day) => {
    for (const table of ['comment_images','attachment_uploads']) {
      sql.prepare('UPDATE ' + table + ' SET created_at=created_at-? WHERE id=?').run(ms,id);
    }
  };
  return {db,sql,single,state,bucket,files,upload,discard,sweep,age};
}

test('lost R2 acknowledgement resumes the same bytes without overwriting or charging twice', async t => {
  const {bucket,files,single,upload} = setup(t);
  const key = randomUUID(), put = bucket.put;
  bucket.put = async (...args) => { await put(...args); throw Error('lost'); };
  await assert.rejects(upload(key), /lost/);
  assert.equal(single('SELECT count(*) n FROM comment_images').n,0);
  bucket.put = put;
  const first = await upload(key);
  assert.deepEqual(await upload(key), first);
  assert.equal(files.size,1);
  assert.equal(single('SELECT count(*) n FROM rate_limit_charges').n,1);
  const body = Buffer.from(gif);
  body[14] ^= 1;
  await assert.rejects(upload(key,body),/REQUEST_CONFLICT/);
  assert.deepEqual(files.get('uploads/' + first.imageId),gif);
});

test('D1 registration failure compensates only the verified attempt, never a committed image', async t => {
  const {db,sql,files,upload,single} = setup(t);
  const key = randomUUID();
  sql.exec("CREATE TRIGGER fail BEFORE INSERT ON comment_images BEGIN SELECT RAISE(ABORT,'fault'); END");
  await assert.rejects(upload(key),/fault/);
  assert.equal(files.size,0);
  assert.equal(single('SELECT state FROM attachment_uploads').state,'aborted');
  sql.exec('DROP TRIGGER fail');
  const batch = db.batch;
  db.batch = async statements => {
    const result = await batch(statements);
    if (statements[0].query.includes('INSERT INTO comment_images')) throw Error('ack');
    return result;
  };
  const {imageId} = await upload(key);
  assert.deepEqual(files.get('uploads/' + imageId), gif);
  assert.equal(single('SELECT count(*) n FROM comment_images').n,1);
});

test('concurrent late put after failed registration cannot leave a published or orphan image', async t => {
  const {sql,bucket,files,upload,single} = setup(t);
  const key = randomUUID(), put = bucket.put;
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  bucket.put = async (...args) => {
    bucket.put = put;
    started.resolve();
    await release.promise;
    return put(...args);
  };
  sql.exec("CREATE TRIGGER fail BEFORE INSERT ON comment_images BEGIN SELECT RAISE(ABORT,'fault'); END");
  const slow = upload(key);
  await started.promise;
  await assert.rejects(upload(key),/fault/);
  release.resolve();
  await assert.rejects(slow);
  assert.equal(single('SELECT count(*) n FROM comment_images').n,0);
  assert.equal(files.size,0);
});

for (const fault of ['delete', 'put acknowledgement']) {
  test('late write after compensation can be reconciled even after losing ' + fault, async t => {
    const {sql,bucket,files,upload,sweep,state} = setup(t);
    const key = randomUUID(), {put, delete:remove} = bucket;
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    bucket.put = async (...args) => {
      bucket.put = put;
      started.resolve();
      await release.promise;
      const response = await put(...args);
      if (fault === 'put acknowledgement') throw Error('lost');
      return response;
    };
    sql.exec("CREATE TRIGGER fail BEFORE INSERT ON comment_images BEGIN SELECT RAISE(ABORT,'fault'); END");
    const slow = upload(key);
    await started.promise;
    await assert.rejects(upload(key),/fault/);
    sql.exec('DROP TRIGGER fail');
    const next = (await upload(key)).imageId;
    bucket.delete = async () => { throw Error('retry'); };
    release.resolve();
    await assert.rejects(slow);
    bucket.delete = remove;
    assert.equal(files.size,2);
    if (fault === 'put acknowledgement') {
      const later = Date.now() + day + 1000;
      t.mock.method(Date,'now',() => later);
      sql.prepare('UPDATE comment_images SET created_at=? WHERE id=?').run(later,next);
      sql.prepare('UPDATE attachment_uploads SET created_at=? WHERE id=?').run(later,next);
    }
    assert.equal(await sweep(),1);
    assert.equal(state(next),'ready');
    assert.deepEqual([...files.keys()],['uploads/' + next]);
    assert.equal(await sweep(),0);
  });
}

test('unverified object retained for investigation cannot become readable', async t => {
  const {bucket,files,upload,single} = setup(t);
  const key = randomUUID(), put = bucket.put;
  bucket.put = async (...args) => {
    const saved = await put(...args);
    files.get(args[0])[14] ^= 1;
    return saved;
  };
  await assert.rejects(upload(key),/OBJECT_MISMATCH/);
  bucket.put = put;
  await assert.rejects(upload(key),/OBJECT_MISMATCH/);
  assert.equal(files.size,1);
  assert.equal(single('SELECT count(*) n FROM comment_images').n,0);
});

test('cleanup disabled during migration, exact expiry and transient delete failures are retry-safe', async t => {
  const {files,bucket,state,upload,sweep,age,discard} = setup(t);
  const now = Date.now();
  t.mock.method(Date,'now',() => now);
  const first = (await upload()).imageId, next = (await upload()).imageId;
  age(first,day-1);
  await discard(next);
  await discard(next);
  assert.equal(await sweep('migration'),0);
  assert.equal(await sweep('rehearsal'),0);
  assert.equal(files.size,2);
  assert.equal(await sweep(),1);
  assert.equal(state(first),'ready');
  age(first,1);
  const remove = bucket.delete;
  bucket.delete = async key => { await remove(key); throw Error('ack'); };
  await assert.rejects(sweep(),/CLEANUP_INCOMPLETE/);
  assert.equal(state(first),'purging');
  bucket.delete = remove;
  assert.equal(await sweep(),1);
  assert.equal(state(first),'removed');
  assert.equal(await sweep(),0);
  assert.equal(files.size,0);
});

test('25 older references never starve new work, orphan archives survive, and damaged bytes block deletion', async t => {
  const {sql,files,upload,sweep,state,age} = setup(t);
  const id = (await upload()).imageId, other = (await upload()).imageId;
  for (let n=0;n<25;n++) {
    const name = 'bound-' + n;
    sql.prepare("INSERT INTO comments(id,creation_time,owner,pathname,author_name,body,created_at,image_ids) VALUES(?,1,'owner','/x/','a','b',1,?)")
      .run(name,JSON.stringify([name]));
    sql.prepare("INSERT INTO attachment_uploads VALUES(?,'owner','comment',?,?,?,?,'image/gif',1,NULL,'ready')")
      .run(name,name,'uploads/' + name,digest(gif),gif.length);
    sql.prepare("INSERT INTO comment_images VALUES(?,1,'owner',NULL,?,?, 'image/gif',?,'comment',1,?,NULL,NULL)")
      .run(name,'uploads/' + name,digest(gif),gif.length,name);
    files.set('uploads/' + name,gif);
  }
  files.set('snapshot/batch/orphan',gif);
  age(id);
  age(other);
  files.get('uploads/' + id)[14] ^= 1;
  await assert.rejects(sweep(),/CLEANUP_INCOMPLETE/);
  assert.equal(state(other),'removed');
  assert.equal(files.size,27);
  assert.equal(state(id),'ready');
  sql.prepare("UPDATE comments SET image_ids=? WHERE id='bound-0'").run(JSON.stringify(['bound-0',id]));
  files.set('uploads/' + id,gif);
  assert.equal(await sweep(),0);
  assert.equal(files.size,27);
});

test('an unexplained missing object preserves the expired image and upload evidence', async t => {
  const {files,upload,state,sweep,age,single} = setup(t);
  const id = (await upload()).imageId;
  age(id);
  files.clear();
  await assert.rejects(sweep(), /CLEANUP_INCOMPLETE/);
  assert.equal(state(id),'ready');
  assert.equal(single('SELECT id FROM comment_images').id,id);
});

test('a full page of damaged objects cannot starve independent cleanup', async t => {
  const {files,sql,upload,discard,sweep,state} = setup(t);
  for (let i=0; i<25; i++) {
    const id = 'bad-' + i;
    sql.prepare("INSERT INTO attachment_uploads VALUES(?,'owner','comment',?,?,?,?,'image/gif',1,NULL,'purging')")
      .run(id,id,'uploads/' + id,digest(gif),gif.length);
    files.set('uploads/' + id,Buffer.alloc(gif.length));
  }
  const id = (await upload()).imageId;
  await discard(id);
  await assert.rejects(sweep(), /CLEANUP_INCOMPLETE/);
  assert.equal(state(id),'retired');
  await assert.rejects(sweep(), /CLEANUP_INCOMPLETE/);
  assert.equal(state(id),'removed');
  assert.equal(files.size,25);
});

test('an exhausted upload budget rejects before the ninth R2 write', async t => {
  const {files,upload} = setup(t);
  const now = Date.now();
  t.mock.method(Date,'now',() => now);
  for (let i=0;i<8;i++) await upload();
  await assert.rejects(upload(), /RATE_LIMITED/);
  assert.equal(files.size,8);
});
