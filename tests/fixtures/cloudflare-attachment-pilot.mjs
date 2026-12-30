import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

// Two-by-two solid-color test images. No external assets or service URLs.
const samples = {
  'jpeg': '/9j/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAACAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABAX/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCbAHpj/9k=',
  'webp': 'UklGRjIAAABXRUJQVlA4ICYAAACQAQCdASoCAAIAAUAmJQBOl0AAcwAA/vQYtuuMdqr6+AKfcAAAAA==',
  'png': 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEUlEQVQImWMwDEw0DExkgFAAGCIDjdsTQboAAAAASUVORK5CYII=',
  'gif': 'R0lGODlhAgACAIAAAExpcTFRYSH5BAUAAAAALAAAAAACAAIAAAICjFMAOw==',
};
const gif = Buffer.from(samples.gif, 'base64');
const root = fileURLToPath(new URL('../../', import.meta.url));
export async function attachmentOperations() {
  const bundle = await build({ stdin: { resolveDir: root, contents:
    "export * from './worker/lib/attachment-access.ts'; export * from './worker/lib/attachment-lifecycle.ts';" +
    "export { commitOperation } from './worker/lib/write-batch.ts';" },
    platform: 'node', format: 'esm', bundle: true, write: false });
  return import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'));
}

export async function verifyAttachmentPilot({ change, dev, origin, fixture, issuer }) {
  const { prepareAttachmentBindings, prepareCommentImageRetirement, listAttachmentImages, collectAttachments, commitOperation } =
    await attachmentOperations();
  const base = origin + '/api/v1/attachments/';
  const who = sub => ({ authorization: 'Bearer ' + fixture.sign({sub}) });
  async function call(path, status, method = 'GET', sub = 'memberA', body, headers) {
    const response = await dev().fetch(base + path, { method, body,
      headers: { origin, ...who(sub), ...headers } });
    assert.equal(response.status, status, method + ' attachment expected ' + status + ', got ' + response.status);
    assert.match(response.headers.get('cache-control'), /private, no-store/);
    return response;
  }
  const flags = { BACKEND_WRITES_ENABLED: 'true', BOOKMARK_PILOT: 'isolated-v1' };
  await change(flags);
  await call('comment', 404, 'POST');
  await change({ ...flags, ATTACHMENT_PILOT: 'isolated-v1', APP_ENV: 'production' });
  await call('comment', 404, 'POST');
  await change({ ...flags, ATTACHMENT_PILOT: 'isolated-v1' });
  const {DB, ATTACHMENTS} = await dev().getEnv();
  const author = {owner: issuer + '|memberA', expiresAt: Date.now() + 60_000, ready:true, isAdmin:false};
  const key = crypto.randomUUID();
  const send = (purpose, status, bytes = gif, type = 'gif', id = key, headers = {}) =>
    call(purpose, status, 'POST', 'memberA', bytes, { 'content-type':'image/' + type, 'x-request-id':id, ...headers });
  await call('comment',204,'OPTIONS');
  await send('comment',401,gif,'gif',key,{authorization:''});
  await send('comment',403,gif,'gif',key,{origin:'https://wrong.invalid'});
  await send('consultation',403,gif,'gif',key,{'sec-fetch-site':'cross-site'});
  await send('comment?purpose=consultation',404);
  await send('comment',400,gif,'jpeg');
  await send('comment',400,gif.subarray(0,10));
  await send('comment',413,new Uint8Array(5 * 1024 * 1024 + 1));
  const ids = [];
  for (const [type, text] of Object.entries(samples)) {
    const bytes = Buffer.from(text, 'base64');
    const { imageId } = await (await send('comment',201,bytes,type,type === 'gif' ? key : crypto.randomUUID())).json();
    assert.match(imageId, /^[a-f0-9-]{36}$/);
    ids.unshift(imageId);
    const response = await call('comment/' + imageId, 200);
    assert.equal(response.headers.get('content-type'), 'image/' + type);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('cross-origin-resource-policy'), 'same-origin');
    assert.equal(response.headers.has('location'), false);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  }
  const path = 'comment/' + ids[0];
  assert.deepEqual(await (await send('comment',201)).json(), { imageId:ids[0] });
  await send('consultation',409);
  await call(path,404,'GET','memberB');
  await call(path,404,'DELETE','memberB');
  await call('consultation/' + ids[0],404);
  assert.deepEqual(await (await call(path + '/url',200)).json(), {url:'/api/v1/attachments/' + path});
  const bind = (target, images) => prepareAttachmentBindings(DB, ATTACHMENTS, author, target, images);
  const create = (ordered, requestId = 'fixture-comment-with-images') => commitOperation(DB, author,
    { action:'comment.add', requestId, limiter:'commentWrites', args:['/post/','body',...ordered] },
    (id, now) => ({ events:[], statements:[
      DB.prepare("INSERT INTO comments(id,creation_time,owner,pathname,author_name,body,created_at,image_ids) " +
        "VALUES(?,?,?,'/post/','test','body',?,?)").bind(id,now,author.owner,now,JSON.stringify(ordered)),
    ] }), id => bind({ purpose:'comment',commentId:id },ordered));
  const [one, two] = await Promise.all([create(ids), create(ids)]);
  assert.equal(one.id,two.id);
  assert.notEqual(one.replay,two.replay);
  assert.deepEqual(await create(ids), {id:one.id,replay:true});
  await assert.rejects(create([...ids].reverse()),/REQUEST_CONFLICT/);
  await assert.rejects(create(ids,'other-comment-with-images'),/INVALID_ATTACHMENT/);
  const post = {purpose:'comment',commentId:one.id};
  const images = await listAttachmentImages(DB,author,post);
  assert.deepEqual(images.map(i => i.id), ids);
  await call(path,200,'GET','memberB');
  await call(path,404,'DELETE');
  await assert.rejects(bind(post,ids),/INVALID_ATTACHMENT/);
  await DB.batch([DB.prepare("UPDATE comments SET deleted_at=2,image_ids=NULL,body='' WHERE id=?").bind(post.commentId),
    ...prepareCommentImageRetirement(DB,post.commentId)]);
  await call(path,404,'GET','memberA');
  const { imageId } = await (await send('consultation',201,gif,'gif',crypto.randomUUID())).json();
  const privatePath = 'consultation/' + imageId;
  await call(privatePath,404,'GET','author');
  const target = {purpose:'consultation',threadId:'thread',messageId:'message'};
  await DB.batch([
    DB.prepare("INSERT INTO consultation_threads VALUES('thread',1,?,'sample','waiting',1,1,'thread-request')").bind(author.owner),
    DB.prepare("INSERT INTO consultation_messages VALUES('message',1,'thread','member','message',1,'msg-request',?,?)")
      .bind(author.owner,JSON.stringify([imageId])),
    ...await bind(target,[imageId]),
  ]);
  await call(privatePath,200,'GET','memberA');
  await call(privatePath,200,'GET','author');
  await call(privatePath,404,'GET','memberB');
  await call(privatePath,404,'DELETE');
  assert.equal(await collectAttachments(DB,ATTACHMENTS,'migration'),0);
  assert.equal(await collectAttachments(DB,ATTACHMENTS,'rehearsal'),0);
  assert.equal((await ATTACHMENTS.list({prefix:'uploads/'})).objects.length,5);
  assert.equal(await DB.prepare("SELECT count(*) AS n FROM rate_limit_charges WHERE name='commentUploads'").first('n'),5);
  await change({});
  await call(privatePath,404);
  console.log('Private image upload, D1 binding order, consultation visibility and deletion passed in workerd.');
}
