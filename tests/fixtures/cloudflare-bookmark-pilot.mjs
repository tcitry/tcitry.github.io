import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

const buffers = new WeakMap();
export async function version(reader) {
  const controller = new AbortController();
  let state = buffers.get(reader);
  if (!state) buffers.set(reader, state = { decoder: new TextDecoder(), pending: '' });
  try {
    while (!state.pending.includes('\n\n')) {
      const chunk = await Promise.race([reader.read(), delay(4500, null, { signal: controller.signal })]);
      assert.ok(chunk?.value && !chunk.done, 'Bookmark event did not arrive');
      state.pending += state.decoder.decode(chunk.value, { stream: true });
    }
    const end = state.pending.indexOf('\n\n') + 2;
    const frame = state.pending.slice(0, end);
    state.pending = state.pending.slice(end);
    assert.match(frame, /^data: \{"version":\d+\}\n\n$/);
    return JSON.parse(frame.slice(6)).version;
  } finally {
    controller.abort();
  }
}

export async function verifyBookmarkPilot({ change, dev, origin, fixture }) {
  const flags = { BACKEND_WRITES_ENABLED: 'true', BOOKMARK_PILOT: 'isolated-v1' };
  const path = origin + '/api/v1/bookmarks/';
  const old = '/docs/Golang/00-overview/';
  const current = '/docs/Linux/Golang/00-overview/';
  const create = { pathname: current, title: 'Pilot example', bookmarked: true, requestId: 'example-bookmark-0001' };
  const who = sub => ({ authorization: 'Bearer ' + fixture.sign({ sub }) });
  const post = async (action, body, sub = 'memberA', status = 200, override = {}) => {
    const response = await dev().fetch(path + action, {
      method: 'POST', headers: { 'content-type': 'application/json', origin, ...who(sub), ...override },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    assert.equal(response.status, status, 'Unexpected ' + action + ' response ' + response.status + ': ' + text);
    assert.match(response.headers.get('cache-control'), /private, no-store/);
    assert.doesNotMatch(text, /memberA|memberB|synthetic-session|Bearer |eyJhbGci/);
    return JSON.parse(text);
  };
  await post('set', create, 'memberA', 404);
  await change({ ...flags, APP_ENV: 'production' });
  await post('set', create, 'memberA', 404);
  await change(flags);
  await post('set', create, 'memberA', 403, { origin: 'https://wrong.invalid' });
  await post('set', create, 'memberA', 401, { authorization: '' });
  await post('set', { ...create, owner: 'memberB' }, 'memberA', 400);
  await post('get', { pathname: 'x'.repeat(9000) }, 'memberA', 400);
  await post('get', { pathname: old }, 'memberA', 400, { 'content-type': 'text/plain' });
  assert.equal((await dev().fetch(path + 'events')).status, 401);
  assert.equal((await dev().fetch(path + 'events?token=synthetic-only', { headers: who('memberA') })).status, 404);
  const stream = async (sub, extra = {}) => {
    const token = fixture.sign({ sub, ...extra });
    const res = await dev().fetch(path + 'events', { headers: { authorization: 'Bearer ' + token } });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /^text\/event-stream/);
    return res.body.getReader();
  };
  const short = await stream('memberA', { exp: Math.floor(Date.now() / 1000) + 3 });
  assert.equal(await version(short), 0);
  const deadline = new AbortController();
  try {
    const last = await Promise.race([short.read(), delay(5500, null, { signal: deadline.signal })]);
    assert.equal(last?.done, true, 'SSE must close at the Clerk expiry before the regular reconnect');
  } finally {
    deadline.abort();
    await short.cancel();
  }
  const a = await stream('memberA');
  const b = await stream('memberB');
  const other = await stream('memberA', { sid: 'second-synthetic-session' });
  const readers = [a, b, other];
  try {
    assert.deepEqual(await Promise.all(readers.map(version)), [0, 0, 0]);
    assert.deepEqual(await post('set', create), { bookmarked: true });
    assert.deepEqual(await Promise.all([version(a), version(other)]), [1, 1]);
    assert.deepEqual(await post('get', { pathname: old }), { bookmarked: true });
    assert.deepEqual(await post('get', { pathname: current }, 'memberB'), { bookmarked: false });
    await post('set', { ...create, title: 'Changed' }, 'memberA', 409);
    for (let i = 0; i < 20; i++) {
      await post('set', { ...create, requestId: 'example-repeat-000' + i });
    }
    const first = await post('list', { limit: 1 });
    assert.equal(first.items.length, 1);
    assert.equal(first.items[0].title, create.title);
    assert.equal(first.items[0].pathname, old);
    assert.equal(first.cursor, null);
    const { DB } = await dev().getEnv();
    const count = table => DB.prepare('SELECT count(*) AS n FROM ' + table).first('n');
    const changed = await count("outbox WHERE kind='bookmark.changed'");
    assert.equal(changed, 1);
    assert.equal(await count("rate_limit_charges WHERE operation_id LIKE 'bookmark.set:%'"), 1);
    await post('set', create, 'memberB');
    assert.equal(await version(b), 1);
    await post('set', { ...create, requestId: 'example-bookmark-0002', bookmarked: false });
    assert.equal(await version(other), 2);
    assert.deepEqual(await post('set', create), { bookmarked: false });
    assert.deepEqual(await post('get', { pathname: old }, 'memberB'), { bookmarked: true });
    await a.cancel();
    const again = await stream('memberA');
    readers.push(again);
    assert.equal(await version(again), 2);
    // Simulate a committed event for which the immediate wake-up was lost.
    await DB.prepare("UPDATE outbox SET status='ready',next_at=0 WHERE kind='bookmark.changed' AND resource_id IN " +
      "(SELECT result_id FROM operation_receipts WHERE action='bookmark.set' AND request_id='example-bookmark-0001' AND owner LIKE '%|memberA')").run();
    assert.equal((await dev().scheduled({ cron: '*/5 * * * *' })).outcome, 'ok');
    assert.equal(await version(again), 3);
    assert.equal(await count("outbox WHERE kind='bookmark.changed' AND status='accepted'"), 3);
  } finally {
    await Promise.allSettled(readers.map(r => r.cancel()));
  }
  await change({});
  await post('get', { pathname: current }, 'memberA', 404);
  console.log('Isolated bookmark writes, account isolation, two-device events and recovery passed.');
}
