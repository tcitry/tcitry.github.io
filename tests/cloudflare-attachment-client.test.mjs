import assert from 'node:assert/strict';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {attachmentAlias} from './fixtures/attachment-client-build.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const {outputFiles} = await build({
  stdin: {resolveDir: root, contents: [
    "export {createWorkerSession} from './src/components/auth/worker-session';",
    "export {createWorkerAttachments} from './src/components/comments/worker-attachments';",
  ].join('\n')},
  bundle: true, write: false, platform: 'node', format: 'esm',
});
const {createWorkerSession, createWorkerAttachments} = await import(
  'data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'),
);
const bytes = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
const gif = new File([bytes], 'ignored.gif', {type: 'image/gif'});
const mime = {'content-type': 'image/gif'};
const id = 'stored_1';
const token = 'synthetic-only';
const base = '/api/v1/attachments/';
const tick = () => new Promise(resolve => setImmediate(resolve));
const safe = code => err => {
  assert.equal(err.name, 'ImageUploadError');
  assert.doesNotMatch(err.message, /synthetic-only|provider-detail|https:|<html>/);
  if (code) assert.equal(err.code, code);
  return true;
};

function setup(fetcher, getToken = async () => token) {
  let userId = 'a';
  const current = () => ({userId, sessionId: 'session-' + userId});
  const session = createWorkerSession({current, getToken}, fetcher);
  return {client: createWorkerAttachments(session), session, change() { userId = 'b'; }};
}

test('the isolated preview and consultation composer have no Convex runtime or public storage URL', async () => {
  const result = await build({
    absWorkingDir: root,
    entryPoints: ['src/components/comments/CommentImages.tsx', 'src/components/consultations/ConsultationImages.tsx'],
    plugins: [attachmentAlias], outdir: 'out', external: ['*.css'],
    jsx: 'automatic', bundle: true, platform: 'browser', write: false, metafile: true,
  });
  const files = Object.keys(result.metafile.inputs);
  assert.ok(files.some(name => name.endsWith('/worker-attachment-hooks.tsx')));
  for (const file of files) assert.doesNotMatch(file,
    /(^|\/)convex\/|\/(attachment-hooks|comment-image-upload|useAuthenticatedImage)\.ts$/);
});

test('same-origin image IDs, raw retries and purposes stay bound to the active session', async () => {
  const requests = [];
  const {client} = setup(async (path, init) => {
    requests.push({path, init});
    if (init.method === 'GET') return new Response(bytes, {headers: mime});
    if (init.method === 'DELETE') return Response.json({discarded: true});
    if (init.headers.authorization === 'Bearer stale') return new Response(null, {status: 401});
    return Response.json({imageId: id, url: 'https://ignored.invalid/private'}, {status: 201});
  }, async ({skipCache}) => skipCache ? 'renewed' : 'stale');
  for (const purpose of ['comment', 'consultation']) {
    const requestId = crypto.randomUUID();
    assert.equal(await client.upload(purpose, gif, requestId), id);
    const blob = await client.download(purpose, id);
    assert.equal(blob.type, gif.type);
    assert.deepEqual(Buffer.from(await blob.arrayBuffer()), bytes);
    await client.discard(purpose, id);
    const url = base + purpose;
    const file = url + '/' + id;
    const group = requests.splice(0);
    assert.deepEqual(group.map(({path, init}) => [path, init.method]), [
      [url, 'POST'], [url, 'POST'], [file, 'GET'], [file, 'DELETE'],
    ]);
    for (const [i, {init}] of group.entries()) {
      assert.equal(init.mode, 'same-origin');
      assert.equal(init.cache, 'no-store');
      assert.equal(init.credentials, 'omit');
      assert.equal(init.redirect, 'error');
      assert.equal(init.referrerPolicy, i === 2 ? 'no-referrer' : 'strict-origin');
      assert.equal(init.headers.authorization, i === 1 ? 'Bearer renewed' : 'Bearer stale');
      assert.equal(init.headers['x-request-id'], i <= 1 ? requestId : undefined);
      assert.equal(init.headers['content-type'], i <= 1 ? gif.type : undefined);
      assert.equal(init.body, i <= 1 ? gif : undefined);
    }
  }
});

test('invalid files, IDs, request IDs, paths and purposes never request any credential', async () => {
  let tokens = 0;
  const {client} = setup(async () => null, async () => { tokens++; return token; });
  for (const value of ['../id', 'https://other.invalid/file', 'file?token=x', 'file#frag', '/id', '%2F', '', 'a'.repeat(257)]) {
    await assert.rejects(client.download('comment', value), safe('INVALID_FILE'));
    await assert.rejects(client.discard('consultation', value), safe('INVALID_FILE'));
  }
  await assert.rejects(client.download('consultation/../comment', id), safe('INVALID_FILE'));
  await assert.rejects(client.upload('unknown', gif, crypto.randomUUID()), safe('INVALID_FILE'));
  await assert.rejects(client.upload('comment', gif, 'bad'), safe('INVALID_FILE'));
  await assert.rejects(client.upload('comment', new File([], '', {type: gif.type}), crypto.randomUUID()), safe('INVALID_FILE'));
  await assert.rejects(client.upload('comment', new File([bytes], '', {type: 'image/svg+xml'}), crypto.randomUUID()), safe('INVALID_FILE'));
  const tooLarge = new File([new Uint8Array(5 * 1024 * 1024 + 1)], '', {type: gif.type});
  await assert.rejects(client.upload('comment', tooLarge, crypto.randomUUID()), safe('FILE_TOO_LARGE'));
  assert.equal(tokens, 0);
});

test('invalid responses and resource-specific denials expose no server detail', async () => {
  for (const [status, code] of [[400,'INVALID_FILE'], [403,'FORBIDDEN'], [413,'FILE_TOO_LARGE'], [415,'INVALID_FILE'], [429,'RATE_LIMITED']]) {
    const {client, session} = setup(async () => Response.json({message:'provider-detail'}, {status}));
    await assert.rejects(client.upload('comment', gif, crypto.randomUUID()), safe(code));
    assert.equal(session.signal.aborted, false);
  }
  for (const value of [{}, {imageId:'https://other.invalid/key'}, {imageId:1}, {imageId:''}]) {
    const {client} = setup(async () => Response.json(value));
    await assert.rejects(client.upload('comment', gif, crypto.randomUUID()), safe('INVALID_RESPONSE'));
    await assert.rejects(client.discard('comment', id), safe('INVALID_RESPONSE'));
  }
  for (const response of [
    new Response(bytes, {headers:{'content-type':'image/svg+xml'}}),
    new Response(bytes, {headers:{...mime,'content-length': String(bytes.length - 1)}}),
    new Response(bytes, {headers:{...mime,'content-length': String(5 * 1024 * 1024 + 1)}}),
    new Response(null, {headers:mime}),
    new Response(new Uint8Array(5 * 1024 * 1024 + 1), {headers:mime}),
  ]) {
    await assert.rejects(setup(async () => response).client.download('comment', id), safe('INVALID_RESPONSE'));
  }
});

test('late file bytes cannot reappear after a switch, timeout or stalled authentication', async () => {
  let end;
  const stream = new ReadableStream({start(c) { end = () => { c.enqueue(bytes); c.close(); }; }});
  const {client, session, change} = setup(async () => new Response(stream, {headers:mime}));
  const reading = client.download('comment', id);
  await tick();
  change();
  end();
  await assert.rejects(reading, safe('ABORTED'));
  assert.equal(session.signal.aborted, true);

  for (const reason of ['session', 'caller', 'timeout']) {
    let resolve;
    let count = 0;
    const delayed = setup(async () => { count++; }, () => new Promise(done => {resolve = done;}));
    const controller = new AbortController();
    const pending = delayed.client.upload('comment', gif, crypto.randomUUID(), controller.signal);
    await tick();
    if (reason === 'session') delayed.session.close();
    else controller.abort(new DOMException('provider-detail', reason === 'timeout' ? 'TimeoutError' : 'AbortError'));
    await assert.rejects(pending, safe(reason === 'timeout' ? 'TIMEOUT' : 'ABORTED'));
    resolve(token);
    await tick();
    assert.equal(count, 0);
  }
});
