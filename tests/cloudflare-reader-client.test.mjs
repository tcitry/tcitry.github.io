import assert from 'node:assert/strict';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));
const {outputFiles} = await build({
  stdin: {resolveDir: root, contents: `
    export {createWorkerSession} from './src/components/auth/worker-session';
    export {createWorkerReader} from './src/components/reader/worker-reader';
    export {bindReaderDrafts} from './src/components/reader/worker-reader-drafts';
    export {readAnnotationDraft, saveAnnotationDraft} from './src/scripts/annotation-draft.mjs';
  `},
  bundle: true, write: false, platform: 'node', format: 'esm',
});
const {createWorkerReader, createWorkerSession, bindReaderDrafts, readAnnotationDraft, saveAnnotationDraft} = await import(
  'data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'),
);

const flush = () => new Promise(resolve => setImmediate(resolve));
const path = {pathname: '/docs/test/'};
const article = {...path, title: '示例'};
const row = {...article, updatedAt: 1700000000000};
const highlight = {...article, type: 'highlight', quote: 'sample', prefix: '', suffix: ''};
const annotation = {...row, ...highlight, id: 'annotation-1', note: null};
const endpoint = '/api/v1/reader/';

function setup(t, handler) {
  const requests = [];
  const streams = [];
  const session = createWorkerSession({
    current: () => ({userId: 'a', sessionId: 'session-a'}),
    getToken: async ({skipCache}) => skipCache ? 'renewed' : 'first',
  }, async (url, options) => {
    const body = options.body ? JSON.parse(options.body) : undefined;
    const request = {url, options, body, action: url.split('/').at(-1)};
    if (request.action !== 'events') {
      requests.push(request);
      return handler(request);
    }
    const bodyStream = new ReadableStream({
      start(controller) {
        streams.push({...request, send(version) {
          controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify({version}) + '\n\n'));
        }});
      },
    });
    return new Response(bodyStream, {headers: {'content-type': 'text/event-stream'}});
  });
  t.after(session.close);
  const reader = createWorkerReader(session);
  return {session, reader, streams, requests};
}

test('the isolated reader build replaces both hook modules and consumes no Convex runtime', async () => {
  const entry = 'src/components/reader/';
  const result = await build({
    absWorkingDir: root, write: false, bundle: true, packages: 'external', jsx: 'automatic',
    metafile: true, external: ['*.css'],
    stdin: {resolveDir: root, contents: [
      'ReaderRoot', 'ReaderAnnotations', 'ReadingMarksPanel', 'TextAnnotationsPanel', 'ReadingMarkControl',
    ].map(name => 'export {default as ' + name + "} from './" + entry + name + "';").join('\n')},
    plugins: [{name: 'isolated-reader', setup(build) {
      build.onResolve({filter: /^\.\/reader-hooks(?:-panels)?$/}, () => ({
        path: fileURLToPath(new URL('../src/components/reader/worker-reader-hooks.tsx', import.meta.url)),
      }));
    }}],
  });
  const inputs = result.metafile.inputs;
  assert.ok(inputs[entry + 'worker-reader-hooks.tsx']);
  assert.ok(inputs[entry + 'BookmarkButton.tsx']);
  assert.ok(inputs[entry + 'ReaderLibrary.tsx']);
  assert.ok(!inputs[entry + 'reader-hooks.tsx'] && !inputs[entry + 'reader-hooks-panels.tsx']);
  for (const input of Object.values(inputs)) {
    assert.ok(!input.imports.some(({path}) => /(^|\/)convex(\/|$)/.test(path)), JSON.stringify(input.imports));
  }
});

test('identical reads share cache and account, article and bookmarks use separate authenticated streams', async t => {
  const responses = {
    getReadingMark: {status: 'read'}, listPageTextAnnotations: {items: [{...annotation, owner: 'private'}]},
    listReadingMarks: {items: [{...row, status: 'read'}], cursor: null},
    listTextAnnotations: {items: [annotation], cursor: null},
    get: {bookmarked: true}, list: {items: [row], cursor: null},
  };
  const {reader, streams, requests} = setup(t, ({action}) => Response.json(responses[action]));
  const views = [
    reader.resource('getReadingMark', path), reader.resource('listPageTextAnnotations', path),
    reader.resource('listReadingMarks', {status: 'read'}), reader.resource('listTextAnnotations', {type: 'highlight'}),
    reader.resource('getPage', path), reader.resource('listLibrary', {}),
  ];
  const same = reader.resource('getReadingMark', {...path});
  assert.equal(same, views[0]);
  const stop = [...views, same].map(view => view.subscribe(() => {}));
  await flush();
  assert.deepEqual(streams.map(({url, options, body}) => [url, options.method, body]), [
    [endpoint + 'events', 'POST', path], [endpoint + 'events', 'GET', undefined],
    ['/api/v1/bookmarks/events', 'GET', undefined],
  ]);
  assert.deepEqual(requests.map(r => r.body), [
    path, path, {limit: 20, cursor: null, status: 'read'}, {limit: 20, cursor: null, type: 'highlight'},
    path, {limit: 20, cursor: null},
  ]);
  assert.deepEqual(views.map(v => v.getSnapshot().results), [
    [{status: 'read'}], [annotation], [{...row, status: 'read'}], [annotation], [{bookmarked: true}], [row],
  ]);
  for (const {options} of [...requests, ...streams]) {
    assert.equal(options.headers.authorization, 'Bearer first');
    assert.equal(options.mode, 'same-origin');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.cache, 'no-store');
  }
  streams[0].send(3);
  streams[0].send(2);
  await flush();
  assert.deepEqual(requests.slice(6).map(r => r.action), ['getReadingMark', 'listPageTextAnnotations']);
  stop[0]();
  stop[1]();
  assert.equal(streams[0].options.signal.aborted, false);
  stop.at(-1)();
  assert.equal(streams[0].options.signal.aborted, true);
  assert.deepEqual(same.getSnapshot().results, []);
  assert.ok(streams.slice(1).every(r => !r.options.signal.aborted));
});

test('empty historical pages keep their cursor, and invalidation rebuilds all loaded pages with fresh boundaries', async t => {
  let version = 0;
  const {reader, streams, requests} = setup(t, ({body}) => {
    if (!body.cursor) return Response.json({items: version ? [annotation] : [], cursor: 'next-' + version});
    return Response.json({items: [{...annotation, id: body.cursor}], cursor: null});
  });
  const list = reader.resource('listTextAnnotations', {}, 1);
  list.subscribe(() => {});
  await flush();
  assert.equal(list.getSnapshot().status, 'CanLoadMore');
  list.loadMore(1);
  list.loadMore(1);
  await flush();
  assert.deepEqual(list.getSnapshot().results.map(row => row.id), ['next-0']);
  version++;
  streams[0].send(version);
  await flush();
  assert.deepEqual(requests.map(r => r.body.cursor), [null, 'next-0', null, 'next-1']);
  assert.deepEqual(list.getSnapshot().results.map(row => row.id), [annotation.id, 'next-1']);
  assert.equal(list.getSnapshot().status, 'Exhausted');
});

test('writes are ordered, repeat the original ID on token refresh and continue after a failed write', async t => {
  const {reader, requests, session} = setup(t, ({action, options}) => {
    if (action === 'setReadingMark') return options.headers.authorization === 'Bearer first'
      ? new Response(null, {status: 401}) : Response.json({status: 'read'});
    if (action === 'clearReadingMark') return Response.json({status: null});
    if (action === 'createTextAnnotation') return Response.json({id: 'test'});
    if (action === 'deleteTextAnnotation') return new Response(null, {status: 429});
    return Response.json({bookmarked: true});
  });
  await assert.rejects(session.reader('../unknown', {}, session.signal), /UNKNOWN_VIEW/);
  await Promise.all([
    reader.mutate('setReadingMark', {...article, status: 'read'}),
    reader.mutate('clearReadingMark', path),
    reader.mutate('createTextAnnotation', highlight),
    assert.rejects(reader.mutate('deleteTextAnnotation', {id: 'test'}), /RATE_LIMITED/),
    reader.mutate('setBookmark', {...article, bookmarked: true}),
  ]);
  assert.deepEqual(requests.map(r => r.url), [
    ...['setReadingMark', 'setReadingMark', 'clearReadingMark', 'createTextAnnotation', 'deleteTextAnnotation']
      .map(name => endpoint + name),
    '/api/v1/bookmarks/set',
  ]);
  assert.equal(requests[0].options.body, requests[1].options.body);
  assert.equal(requests[1].options.headers.authorization, 'Bearer renewed');
  const ids = new Set();
  for (const {body, options} of requests) {
    assert.equal(options.method, 'POST');
    assert.match(body.requestId, /^[\w-]{16,100}$/);
    ids.add(body.requestId);
  }
  assert.equal(ids.size, 5);
  assert.deepEqual(requests.slice(1).map(({body: {requestId, ...args}}) => args), [
    {...article, status: 'read'}, path, highlight, {id: 'test'}, {...article, bookmarked: true},
  ]);
});

test('malformed responses, wrong filters and repeated cursors fail closed and can be retried', async t => {
  const next = [
    {items: [{...row, status: 'studied'}], cursor: null},
    {items: [{...row, status: 'read', pathname: '//other.invalid/'}], cursor: null},
    {items: [{...row, status: 'read'}], cursor: 'again'}, {items: [], cursor: 'again'},
    {items: [], cursor: null},
  ];
  const {reader} = setup(t, () => Response.json(next.shift()));
  const list = reader.resource('listReadingMarks', {status: 'read'});
  list.subscribe(() => {});
  await flush();
  assert.equal(list.getSnapshot().failed, true);
  list.refresh();
  await flush();
  assert.equal(list.getSnapshot().failed, true);
  list.refresh();
  await flush();
  assert.equal(list.getSnapshot().failed, false);
  list.loadMore(20);
  await flush();
  assert.equal(list.getSnapshot().failed, true);
  list.refresh();
  await flush();
  assert.deepEqual(list.getSnapshot(), {status: 'Exhausted', results: [], failed: false});
});

test('a delayed read cannot overwrite a newer mark or repopulate a closed account', async t => {
  const pending = [];
  const {reader, session, streams, requests} = setup(t, () => new Promise(resolve => pending.push(resolve)));
  const view = reader.resource('getReadingMark', path);
  view.subscribe(() => {});
  await flush();
  streams[0].send(10);
  await flush();
  assert.equal(requests[0].options.signal.aborted, true);
  pending[1](Response.json({status: 'read'}));
  await flush();
  pending[0](Response.json({status: 'later'}));
  await flush();
  assert.deepEqual(view.getSnapshot().results, [{status: 'read'}]);
  view.refresh();
  await flush();
  session.close();
  pending[2](Response.json({status: 'studied'}));
  await flush();
  assert.deepEqual(view.getSnapshot().results, []);
  assert.equal(requests[2].options.signal.aborted, true);
  assert.equal(streams[0].options.signal.aborted, true);
  await assert.rejects(reader.mutate('clearReadingMark', path), {name: 'AbortError'});
  const second = setup(t, () => Response.json({status: null})).reader.resource('getReadingMark', path);
  second.subscribe(() => {});
  assert.deepEqual(second.getSnapshot().results, []);
  await flush();
  assert.deepEqual(second.getSnapshot().results, [{status: null}]);
});

test('only a fresh anonymous selection crosses login, while a signed-in draft survives reload for that session alone', async () => {
  const data = new Map();
  const tab = {
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
    removeItem: key => data.delete(key),
  };
  const makeSession = (userId = 'account-1', sessionId = 'session-1') => createWorkerSession({
    current: () => ({userId, sessionId}), getToken: async () => assert.fail('drafts must not request a token'),
  });
  const draft = {...highlight, type: 'note', fresh: true};
  saveAnnotationDraft(tab, {...draft, fresh: false});
  const anonymous = new AbortController();
  const guest = await bindReaderDrafts(null, tab, anonymous.signal);
  assert.equal(readAnnotationDraft(guest), null);
  saveAnnotationDraft(guest, draft);
  anonymous.abort();
  const first = new AbortController();
  const a = await bindReaderDrafts(makeSession(), tab, first.signal);
  assert.deepEqual(readAnnotationDraft(a), draft);
  assert.equal(readAnnotationDraft(tab), null);
  const edited = {...draft, quote: 'selected while signed in', fresh: false};
  saveAnnotationDraft(a, edited);
  assert.doesNotMatch(JSON.stringify([...data]), /account-1|session-1/);
  first.abort();
  assert.equal(readAnnotationDraft(a), null);

  const next = new AbortController();
  const aReloaded = await bindReaderDrafts(makeSession(), tab, next.signal);
  assert.deepEqual(readAnnotationDraft(aReloaded), edited);
  next.abort();
  const bSession = makeSession('account-2', 'session-2');
  const b = await bindReaderDrafts(bSession, tab, new AbortController().signal);
  assert.equal(readAnnotationDraft(b), null);
  assert.equal(data.size, 0);
  saveAnnotationDraft(b, edited);
  saveAnnotationDraft(aReloaded, draft);
  assert.deepEqual(readAnnotationDraft(b), edited);
  bSession.close();
  assert.equal(readAnnotationDraft(b), null);
  assert.equal(data.size, 0);
});

test('a stale draft setup cannot clear the new account and a different session of the same user cannot restore it', async () => {
  const data = new Map();
  const tab = {
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
    removeItem: key => data.delete(key),
  };
  const makeSession = sessionId => createWorkerSession({
    current: () => ({userId: 'one-user', sessionId}), getToken: async () => null,
  });
  const first = new AbortController();
  const a = await bindReaderDrafts(makeSession('a'), tab, first.signal);
  saveAnnotationDraft(a, {...highlight, fresh: false});
  const stale = new AbortController();
  const pending = bindReaderDrafts(makeSession('b'), tab, stale.signal);
  stale.abort();
  assert.equal(await pending, null);
  assert.equal(data.size, 1);
  first.abort();
  const replacement = await bindReaderDrafts(makeSession('c'), tab, new AbortController().signal);
  assert.equal(readAnnotationDraft(replacement), null);
  assert.equal(data.size, 0);
  const returned = await bindReaderDrafts(makeSession('a'), tab, new AbortController().signal);
  assert.equal(readAnnotationDraft(returned), null);
});
