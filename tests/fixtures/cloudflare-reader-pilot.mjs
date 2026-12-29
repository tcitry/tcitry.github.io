import assert from 'node:assert/strict';
import { version } from './cloudflare-bookmark-pilot.mjs';

export async function verifyReaderPilot({ change, dev, origin, fixture }) {
  const base = origin + '/api/v1/reader/';
  const pathname = '/docs/Linux/Golang/00-overview/';
  const legacy = '/docs/Golang/00-overview/';
  const other = '/docs/中文/';
  const member = 'memberA';
  const call = (action, body, sub = member, sid = 'synthetic-session') => dev().fetch(base + action, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', origin, authorization: 'Bearer ' + fixture.sign({ sub, sid }) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const post = async (action, body, sub, status = 200) => {
    const response = await call(action, body, sub);
    assert.equal(response.status, status, action + ' response');
    assert.match(response.headers.get('cache-control'), /private, no-store/);
    return response.json();
  };
  const readers = [];
  const stream = async (path, sub, sid) => {
    const response = await call('events', path && { pathname: path }, sub, sid);
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    readers.push(reader);
    return reader;
  };
  const input = { pathname, title: '测试', status: 'later', requestId: crypto.randomUUID() };
  await post('setReadingMark', input, member, 404);
  await change({ BOOKMARK_PILOT: 'isolated-v1', BACKEND_WRITES_ENABLED: 'true' });
  assert.equal((await dev().fetch(base + 'events')).status, 401);
  await post('events', { pathname, owner: member }, member, 400);
  await post('events', { pathname: '/%2f/' }, member, 400);
  await post('setReadingMark', { ...input, owner: member }, member, 400);
  try {
    const account = await stream();
    const article = await stream(legacy, member, 'other-device');
    const second = await stream(pathname, 'memberB');
    const unrelated = await stream(other);
    assert.deepEqual(await Promise.all(readers.map(version)), [0, 0, 0, 0]);
    await post('setReadingMark', input);
    assert.deepEqual(await Promise.all([version(account), version(article)]), [1, 1]);
    await post('setReadingMark', input);
    assert.deepEqual(await post('getReadingMark', { pathname: legacy }), { status: 'later' });
    assert.deepEqual(await post('getReadingMark', { pathname }, 'memberB'), { status: null });
    const note = { pathname, title: input.title, type: 'note', quote: '第一段\n第二段',
      prefix: '开头', suffix: '结束', note: '好'.repeat(4000), requestId: crypto.randomUUID() };
    const { id } = await post('createTextAnnotation', note);
    assert.deepEqual(await Promise.all([version(account), version(article)]), [2, 2]);
    assert.equal((await post('createTextAnnotation', note)).id, id);
    const del = { id, requestId: crypto.randomUUID() };
    await post('deleteTextAnnotation', del, 'memberB', 400);
    assert.deepEqual((await post('listPageTextAnnotations', { pathname }, 'memberB')).items, []);
    assert.equal((await post('listPageTextAnnotations', { pathname: legacy })).items[0].note, note.note);
    await post('deleteTextAnnotation', del);
    assert.deepEqual(await Promise.all([version(account), version(article)]), [3, 3]);
    await post('setReadingMark', input, 'memberB');
    assert.equal(await version(second), 1);
    await post('setReadingMark', { ...input, pathname: other, requestId: crypto.randomUUID() });
    assert.deepEqual(await Promise.all([version(account), version(unrelated)]), [4, 1]);
    await article.cancel();
    await post('clearReadingMark', { pathname: legacy, requestId: crypto.randomUUID() });
    assert.equal(await version(account), 5);
    const reconnected = await stream(pathname);
    assert.equal(await version(reconnected), 4);
    assert.deepEqual(await post('getReadingMark', { pathname }), { status: null });
    const { DB } = await dev().getEnv();
    await DB.prepare("UPDATE outbox SET status='ready',next_at=0 WHERE kind='reader.changed' AND resource_id=?").bind(id).run();
    assert.equal((await dev().scheduled({ cron: '*/5 * * * *' })).outcome, 'ok');
    assert.deepEqual(await Promise.all([version(account), version(reconnected)]), [6, 5]);
    assert.equal(await DB.prepare("SELECT count(*) AS n FROM outbox WHERE kind='reader.changed' AND status='accepted'").first('n'), 6);
    // Use a dedicated room, independent of the account's business quota.
    const { REALTIME } = await dev().getEnv();
    const gate = REALTIME.getByName('reader-attempts:fixture-only');
    const admit = () => gate.fetch('https://internal.invalid/admit', { method: 'POST' });
    for (let i = 0; i < 120; i++) assert.equal((await admit()).status, 204);
    // A test crossing a minute boundary may have entered a new window.
    let status;
    for (let i = 0; i <= 120 && status !== 429; i++) status = (await admit()).status;
    assert.equal(status, 429);
  } finally {
    await Promise.allSettled(readers.map(reader => reader.cancel()));
    await change({});
  }
  console.log('Isolated reading, article scopes, annotations, retry and reconnect passed.');
}
