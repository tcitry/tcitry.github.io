import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const source = readFileSync(new URL('../src/components/auth/worker-session.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module:ts.ModuleKind.ESNext, target:ts.ScriptTarget.ES2022 },
});
const { createWorkerSession } = await import('data:text/javascript;base64,' + Buffer.from(outputText).toString('base64'));
const current = () => ({ userId:'fixture-user', sessionId:'fixture-session' });
const getToken = async () => 'test-only';

test('worker read refreshes once, never forwards credentials via a URL, cookies or redirect', async () => {
  const calls = [];
  const client = createWorkerSession({ current, getToken:async ({skipCache}) => {
    calls.push(skipCache);
    return skipCache ? 'fresh' : 'old';
  } }, async (url, opts) => {
    assert.equal(url, '/api/v1/me/membership');
    assert.equal(opts.credentials, 'omit');
    assert.equal(opts.redirect, 'error');
    assert.equal(opts.cache, 'no-store');
    assert.equal(opts.referrerPolicy, 'no-referrer');
    return opts.headers.authorization === 'Bearer fresh'
      ? Response.json({ isPro:true }) : new Response(null,{ status:401 });
  });
  assert.deepEqual(await client.read('membership'), { isPro:true });
  assert.deepEqual(calls,[false,true]);
  await assert.rejects(client.read('../other'), /UNKNOWN_VIEW/);
});

test('session change mid-token or mid-response discards the old account, even if an abort is ignored', async () => {
  for (const phase of ['token','fetch','json']) {
    let user = current();
    const switchAt = step => { if (phase === step) user = { ...user, sessionId:'renewed' }; };
    const client = createWorkerSession({ current:() => user, getToken:async () => {
      switchAt('token');
      return 'old';
    } }, async () => {
      switchAt('fetch');
      return { ok:true, status:200, headers:new Headers({'content-type':'application/json'}),
        async json() { switchAt('json'); return { isPro:true }; } };
    });
    const actions = [];
    client.onClose(() => { throw Error('one failure must not block cleanup'); });
    client.onClose(() => actions.push('unsubscribe'));
    client.onClose(() => actions.push('clear private data'));
    await assert.rejects(client.read('membership'), { name:'AbortError' });
    client.close();
    assert.deepEqual(actions, ['unsubscribe','clear private data']);
    assert.equal(client.signal.aborted,true);
  }
});

test('logout, missing token, persisted 401 and forbidden responses revoke access, never retry a 403', async () => {
  assert.throws(() => createWorkerSession({current:() => null, getToken}), /UNAUTHENTICATED/);
  for (const status of [0,401,403]) {
    let requests = 0;
    const client = createWorkerSession({current, getToken:status ? getToken : async () => null}, async () => {
      requests++;
      return new Response(null,{status});
    });
    await assert.rejects(client.read('consultation-role'), status === 403 ? /FORBIDDEN/ : /UNAUTHENTICATED/);
    assert.equal(requests, status === 401 ? 2 : status === 403 ? 1 : 0);
    assert.ok(client.signal.aborted);
    await assert.rejects(client.read('membership'), { name:'AbortError' });
  }
});
