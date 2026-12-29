import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import ts from 'typescript';

async function load(path) {
  const source = readFileSync(new URL('../src/components/' + path + '.ts', import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module:ts.ModuleKind.ESNext, target:ts.ScriptTarget.ES2022 },
  });
  return import('data:text/javascript;base64,' + Buffer.from(outputText).toString('base64'));
}
const { createClerkWorkerSession } = await load('auth/worker-session');
const { createWorkerBookmarks } = await load('reader/worker-bookmarks');
const base = '/api/v1/bookmarks/';
const article = { pathname:'/docs/example/' };
const save = { ...article, title:'Example', bookmarked:true, requestId:'bookmark-request_1' };
const item = { ...article, title:save.title, updatedAt:1_700_000_000_000 };
const settle = () => new Promise(resolve => setImmediate(resolve));

function account(id = 'a') {
  const user = { id };
  return { user, session:{ id:'session-' + id, user, status:'active',
    async getToken({skipCache}) { return id + (skipCache ? '-new' : '-cached'); } } };
}

function setup(t, fetcher) {
  const listeners = new Set();
  const clerk = {
    ...account(),
    addListener(callback) { listeners.add(callback); callback(this); return () => listeners.delete(callback); },
    emit(next) { Object.assign(this, next); for (const listener of listeners) listener(next); },
  };
  const session = createClerkWorkerSession(clerk, fetcher);
  const client = createWorkerBookmarks(session);
  t.after(session.close);
  return { client, session, clerk };
}

function channel() {
  let producer;
  let cancelled = 0;
  const stream = new ReadableStream({
    start(controller) { producer = controller; },
    cancel() { cancelled++; },
  });
  return {
    response: new Response(stream, { headers:{ 'content-type':'text/event-stream; charset=utf-8' } }),
    send(text) { producer.enqueue(new TextEncoder().encode(text)); },
    end() { producer.close(); },
    get cancelled() { return cancelled; },
  };
}

test('fixed same-origin endpoints, minimal request bodies and a single unchanged retry on 401', async t => {
  const requests = [];
  const { client, session } = setup(t, async (url, options) => {
    requests.push({ url, options });
    if (url === base + 'get') return Response.json({ bookmarked:false, ignored:'private' });
    if (url === base + 'list') return Response.json({ items:[{...item, owner:'private'}], cursor:'next-page' });
    if (options.headers.authorization === 'Bearer a-cached') return new Response(null, { status:401 });
    return Response.json({ bookmarked:true });
  });
  assert.deepEqual(await client.get({...article, owner:'ignored'}), { bookmarked:false });
  assert.deepEqual(await client.set({...save, role:'ignored'}), { bookmarked:true });
  assert.deepEqual(await client.list({limit:20, cursor:null}), { items:[item], cursor:'next-page' });
  await client.list({limit:1, cursor:'next-page'});
  await client.list({limit:50});
  const expected = [article, save, save, {limit:20, cursor:null}, {limit:1, cursor:'next-page'}, {limit:50}];
  assert.deepEqual(requests.map(r => r.url), ['get','set','set','list','list','list'].map(name => base + name));
  requests.forEach(({options}, index) => {
    assert.equal(options.headers.authorization, index === 2 ? 'Bearer a-new' : 'Bearer a-cached');
    assert.equal(options.method, 'POST');
    assert.equal(options.headers['content-type'], 'application/json');
    assert.equal(options.mode, 'same-origin');
    assert.equal(options.referrerPolicy, 'strict-origin');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'error');
    assert.equal(options.cache, 'no-store');
    assert.deepEqual(JSON.parse(options.body), expected[index]);
  });
  assert.equal(requests[1].options.body, requests[2].options.body);
  await assert.rejects(session.bookmark('../../private', {}, session.signal), /UNKNOWN_VIEW/);
  assert.equal(requests.length, 6);
});

test('invalid inputs are rejected before sending and malformed results never reach the caller', async t => {
  let fetches = 0;
  const { client } = setup(t, async () => {
    fetches++;
    return Response.json({ bookmarked:1, items:[{ ...item, pathname:'//other.invalid/' }], cursor:null });
  });
  for (const requestId of ['too-short', 'x'.repeat(101), 'x'.repeat(20) + '?', 123]) {
    await assert.rejects(client.set({...save, requestId}), /INVALID_INPUT/);
  }
  for (const limit of [0, 1.5, 51, '20']) await assert.rejects(client.list({limit}), /INVALID_INPUT/);
  await assert.rejects(client.list({limit:3, cursor:'?private'}), /INVALID_INPUT/);
  await assert.rejects(client.get({pathname:'//other.invalid'}), /INVALID_INPUT/);
  await assert.rejects(client.set({...save, bookmarked:1}), /INVALID_INPUT/);
  await assert.rejects(client.set({...save, title:' '}), /INVALID_INPUT/);
  assert.equal(fetches, 0);
  await assert.rejects(client.get(article), /UNAVAILABLE/);
  await assert.rejects(client.list({limit:2}), /UNAVAILABLE/);
});

test('writes keep intent order and a failed operation does not block the next one or replay itself', async t => {
  let finish;
  const inputs = [];
  const { client } = setup(t, async (_, opts) => {
    inputs.push(JSON.parse(opts.body));
    if (inputs.length === 1) return new Promise(resolve => { finish = resolve; });
    if (inputs.length === 2) return new Response(null, { status:409 });
    if (inputs.length === 3) return new Response(null, { status:429 });
    return Response.json({ bookmarked:false });
  });
  const first = client.set(save);
  const undo = {...save, bookmarked:false, requestId:'bookmark-request_2'};
  const second = assert.rejects(client.set(undo), /REQUEST_CONFLICT/);
  await settle();
  assert.deepEqual(inputs, [save]);
  finish(Response.json({ bookmarked:true }));
  await Promise.all([first, second]);
  await assert.rejects(client.set(undo), /RATE_LIMITED/);
  assert.deepEqual(await client.set(undo), { bookmarked:false });
  assert.deepEqual(inputs, [save, undo, undo, undo]);
});

test('shared SSE re-reads state, handles split frames, ignores stale events and late reads', async t => {
  const feed = channel();
  const values = [], pages = [], reads = [], streamRequests = [];
  const { client } = setup(t, async (url, opts) => {
    if (url === base + 'events') {
      streamRequests.push(opts);
      return feed.response;
    }
    if (url === base + 'list') return Response.json({ items:[item], cursor:null });
    if (url === base + 'set') return Response.json({ bookmarked:true });
    return new Promise(resolve => reads.push({ signal:opts.signal, resolve }));
  });
  const leave = client.watch(article, value => values.push(value));
  const leaveList = client.watch({limit:20}, value => pages.push(value));
  await settle();
  assert.equal(streamRequests.length, 1);
  const [stream] = streamRequests;
  assert.equal(stream.method, 'GET');
  assert.equal(stream.headers.authorization, 'Bearer a-cached');
  assert.equal(stream.headers.accept, 'text/event-stream');
  assert.equal(stream.credentials, 'omit');
  assert.equal(stream.body, undefined);
  assert.equal(reads.length, 1);
  feed.send('data: {"vers');
  feed.send('ion":0}\r\n\r');
  await settle();
  assert.equal(reads.length, 1);
  feed.send('\n');
  await settle();
  assert.equal(reads.length, 2);
  assert.equal(reads[0].signal.aborted, true);
  feed.send('data: {"version":2,"bookmarked":false}\n\ndata: {"version":2}\n\ndata: {"version":1}\n\n');
  await settle();
  assert.equal(reads.length, 3);
  assert.equal(pages.length, 3);
  assert.deepEqual(pages.at(-1), { items:[item], cursor:null });
  assert.deepEqual(values, []);
  reads[2].resolve(Response.json({ bookmarked:true }));
  reads[1].resolve(Response.json({ bookmarked:false }));
  reads[0].resolve(Response.json({ bookmarked:false }));
  await settle();
  assert.deepEqual(values, [{ bookmarked:true }]);
  leaveList();
  assert.equal(feed.cancelled, 0);
  await client.set(save);
  await settle();
  assert.equal(reads.length, 4);
  assert.equal(pages.length, 3);
  leave();
  assert.equal(stream.signal.aborted, true);
  assert.equal(feed.cancelled, 1);
  reads[3].resolve(Response.json({ bookmarked:false }));
  await settle();
  assert.deepEqual(values, [{ bookmarked:true }]);
});

test('reconnect backs off, polls when unavailable and re-reads a repeated initial version', async t => {
  t.mock.timers.enable({ apis:['setTimeout'] });
  const feeds = [];
  const values = [];
  let connections = 0;
  const { client } = setup(t, async url => {
    if (url !== base + 'events') return Response.json({ bookmarked:connections > 1 });
    connections++;
    if (connections === 2) throw Error('synthetic disconnect');
    const feed = channel();
    feeds.push(feed);
    return feed.response;
  });
  const leave = client.watch(article, value => values.push(value));
  await settle();
  feeds[0].send('data: {"version":1}\n\n');
  await settle();
  feeds[0].end();
  await settle();
  t.mock.timers.tick(499);
  await settle();
  assert.equal(connections, 1);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(connections, 2);
  assert.equal(values.length, 3);
  t.mock.timers.tick(999);
  await settle();
  assert.equal(connections, 2);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(connections, 3);
  const before = values.length;
  feeds[1].send('data: {"version":1}\n\n');
  await settle();
  assert.equal(values.length, before + 1);
  assert.deepEqual(values.at(-1), { bookmarked:true });
  feeds[1].send('data: {"version":"wrong"}\n\n');
  await settle();
  assert.equal(feeds[1].cancelled, 1);
  assert.equal(values.length, before + 1);
  leave();
  t.mock.timers.tick(120_000);
  await settle();
  assert.equal(connections, 3);
});

test('silent stream times out, visibility, page restore and online resume trigger fresh reads', async t => {
  t.mock.timers.enable({ apis:['setTimeout'] });
  const win = Object.assign(new EventTarget(), { navigator:{ onLine:true } });
  const doc = Object.assign(new EventTarget(), { hidden:false });
  for (const [name, value] of Object.entries({window:win, document:doc})) {
    const old = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable:true, value });
    t.after(() => {
      if (old) Object.defineProperty(globalThis, name, old);
      else delete globalThis[name];
    });
  }
  const feeds = [];
  let reads = 0;
  const { client } = setup(t, async url => {
    if (url !== base + 'events') { reads++; return Response.json({ bookmarked:true }); }
    const feed = channel();
    feeds.push(feed);
    return feed.response;
  });
  const leave = client.watch(article, () => {});
  await settle();
  t.mock.timers.tick(35_000);
  await settle();
  assert.equal(feeds[0].cancelled, 1);
  t.mock.timers.tick(500);
  await settle();
  assert.equal(reads, 2);
  assert.equal(feeds.length, 2);
  for (const [target, pause, resume] of [
    [doc, 'visibilitychange', 'visibilitychange'],
    [win, 'pagehide', 'pageshow'],
    [win, 'offline', 'online'],
  ]) {
    const count = feeds.length;
    doc.hidden = target === doc;
    win.navigator.onLine = pause !== 'offline';
    target.dispatchEvent(new Event(pause));
    assert.equal(feeds.at(-1).cancelled, 1);
    t.mock.timers.tick(60_000);
    await settle();
    assert.equal(feeds.length, count);
    doc.hidden = false;
    win.navigator.onLine = true;
    target.dispatchEvent(new Event(resume));
    await settle();
    assert.equal(feeds.length, count + 1);
    assert.equal(reads, count + 1);
  }
  leave();
  win.dispatchEvent(new Event('pageshow'));
  doc.dispatchEvent(new Event('visibilitychange'));
  await settle();
  assert.equal(reads, 5);
  assert.equal(feeds.length, 5);
});

test('logout and A to B to A revoke streams, pending and queued work and clear current views', async t => {
  for (const next of [account('b'), { user:null, session:null }]) {
    const feed = channel();
    const pending = [], values = [];
    const { client, session, clerk } = setup(t, async (url, opts) => {
      if (url === base + 'events') return feed.response;
      if (url === base + 'get') return Response.json({ bookmarked:true });
      return new Promise(resolve => pending.push({ resolve, signal:opts.signal }));
    });
    client.watch(article, value => values.push(value));
    const saved = assert.rejects(client.set(save), { name:'AbortError' });
    const queued = assert.rejects(client.set({...save, requestId:'bookmark-request_2'}), { name:'AbortError' });
    const page = assert.rejects(client.list({limit:20}), { name:'AbortError' });
    await settle();
    assert.deepEqual(values, [{ bookmarked:true }]);
    clerk.emit(next);
    clerk.emit(account());
    assert.equal(session.signal.aborted, true);
    assert.deepEqual(values, [{ bookmarked:true }, null]);
    assert.equal(pending.length, 2);
    for (const request of pending) {
      assert.equal(request.signal.aborted, true);
      request.resolve(Response.json({ bookmarked:false }));
    }
    await Promise.all([saved, queued, page]);
    assert.equal(feed.cancelled, 1);
    await assert.rejects(client.get(article), { name:'AbortError' });
    assert.throws(() => client.watch(article, () => {}), { name:'AbortError' });
    assert.equal(pending.length, 2);
  }
});

test('an expired stream retries once with a fresh token, persistent denial cannot reconnect', async t => {
  t.mock.timers.enable({ apis:['setTimeout'] });
  for (const status of [401, 403]) {
    const headers = [];
    const { client, session } = setup(t, async (url, opts) => {
      if (url !== base + 'events') return Response.json({ bookmarked:true });
      headers.push(opts.headers.authorization);
      return new Response(null, { status });
    });
    const values = [];
    client.watch(article, value => values.push(value));
    await settle();
    assert.equal(session.signal.aborted, true);
    assert.equal(values.at(-1), null);
    t.mock.timers.tick(120_000);
    await settle();
    assert.deepEqual(headers, status === 401 ? ['Bearer a-cached', 'Bearer a-new'] : ['Bearer a-cached']);
  }
});

test('closing the adapter discards a late subscription response without closing the account session', async t => {
  let finish;
  const feed = channel();
  const { client, session } = setup(t, async url => {
    if (url === base + 'events') return new Promise(resolve => { finish = resolve; });
    return Response.json({ bookmarked:false });
  });
  const values = [];
  client.watch(article, value => values.push(value));
  await settle();
  client.close();
  finish(feed.response);
  await settle();
  assert.equal(feed.cancelled, 1);
  assert.equal(session.signal.aborted, false);
  assert.equal(values.at(-1), null);
  await assert.rejects(client.list({limit:10}), { name:'AbortError' });
});

test('a switch before the first listener emission prevents subscription and stale errors', async t => {
  const { client, session, clerk } = setup(t, async () => assert.fail('stale fetch'));
  const notifications = [];
  Object.assign(clerk, account('b')); // Clerk state changed just before its listener ran.
  client.watch(article, value => notifications.push(value), () => notifications.push('late error'));
  await settle();
  assert.equal(session.signal.aborted, true);
  assert.deepEqual(notifications, [null]);
});
