import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const source = readFileSync(new URL('../src/components/auth/worker-session.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module:ts.ModuleKind.ESNext, target:ts.ScriptTarget.ES2022 },
});
const { createWorkerSession, createClerkWorkerSession } = await import(
  'data:text/javascript;base64,' + Buffer.from(outputText).toString('base64')
);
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

function account(id = 'A', sessionId = 'session-' + id) {
  const user = { id };
  return { user, session: { status:'active', id:sessionId, user, getToken } };
}

function clerkFixture(initial = account()) {
  const listeners = new Set();
  return {
    ...initial,
    listeners,
    addListener(callback) {
      listeners.add(callback);
      callback(this);
      return () => listeners.delete(callback);
    },
    emit(next) {
      Object.assign(this, next);
      for (const callback of listeners) callback(next);
    },
  };
}

test('Clerk reads use the specific active session and dispose the listener on unmount', async () => {
  const clerk = clerkFixture();
  const original = clerk.session;
  const calls = [];
  original.getToken = async function (options) {
    calls.push([this === original, options]);
    return options.skipCache ? 'fresh' : 'stale';
  };
  const client = createClerkWorkerSession(clerk, async (url, options) => {
    assert.equal(url, '/api/v1/me/consultation-role');
    return options.headers.authorization === 'Bearer fresh' ?
      Response.json({ isAdmin:false }) : new Response(null, { status:401 });
  });
  assert.equal(clerk.listeners.size, 1);
  // Clerk can emit fresh resource instances without changing account or session.
  clerk.emit(account());
  assert.deepEqual(await client.read('consultation-role'), { isAdmin:false });
  assert.deepEqual(calls, [[true, {skipCache:false}], [true, {skipCache:true}]]);
  client.close();
  client.close();
  assert.equal(clerk.listeners.size, 0);
  assert.equal(client.signal.aborted, true);
});

test('idle Clerk clients close immediately on logout, loading, pending, account or session changes', async () => {
  const pending = account();
  pending.session.status = 'pending';
  const mismatch = { session:account().session, user:account('B').user };
  const signedOut = { user:null, session:null };
  const loading = { user:undefined, session:undefined };
  for (const initial of [pending, mismatch, signedOut, loading]) {
    const clerk = clerkFixture(initial);
    assert.throws(() => createClerkWorkerSession(clerk), /UNAUTHENTICATED/);
    assert.equal(clerk.listeners.size, 0);
  }
  for (const next of [signedOut, loading, pending, mismatch, account('B', 'session-A'), account('A', 'renewed')]) {
    const clerk = clerkFixture();
    const client = createClerkWorkerSession(clerk, async () => assert.fail('stale read'));
    let cleared = 0;
    client.onClose(() => cleared++);
    clerk.emit(next);
    assert.equal(client.signal.aborted, true);
    assert.equal(clerk.listeners.size, 0);
    assert.equal(cleared, 1);
    await assert.rejects(client.read('membership'), { name:'AbortError' });
  }
});

test('Clerk A to B to A invalidates an in-flight read even if the same session returns', async () => {
  for (const phase of ['token','response']) {
    const first = account();
    const clerk = clerkFixture(first);
    const switchBack = () => {
      clerk.emit(account('B'));
      clerk.emit(first);
    };
    first.session.getToken = async () => {
      if (phase === 'token') switchBack();
      return 'old';
    };
    let fetches = 0;
    const client = createClerkWorkerSession(clerk, async () => {
      fetches++;
      switchBack();
      return Response.json({ isPro:true });
    });
    await assert.rejects(client.read('membership'), { name:'AbortError' });
    assert.equal(fetches, phase === 'token' ? 0 : 1);
    assert.equal(clerk.listeners.size, 0);
    first.session.getToken = getToken;
    const next = createClerkWorkerSession(clerk, async () => Response.json({ isPro:false }));
    assert.deepEqual(await next.read('membership'), { isPro:false });
    next.close();
  }
});

test('Clerk token failures close the client without exposing provider details', async () => {
  for (const refresh of [false, true]) {
    const clerk = clerkFixture();
    clerk.session.getToken = ({ skipCache }) => {
      if (!refresh) throw Error('sensitive exception');
      if (skipCache) return Promise.reject(Error('sensitive rejection'));
      return Promise.resolve('stale');
    };
    const client = createClerkWorkerSession(clerk, async () => new Response(null, { status:401 }));
    await assert.rejects(client.read('membership'), { message:'UNAUTHENTICATED' });
    assert.equal(client.signal.aborted, true);
    assert.equal(clerk.listeners.size, 0);
  }
});

test('a synchronous Clerk switch during listener registration immediately unregisters', () => {
  const clerk = clerkFixture();
  let disposed = 0;
  clerk.addListener = callback => {
    callback(account('B'));
    return () => disposed++;
  };
  assert.throws(() => createClerkWorkerSession(clerk), /UNAUTHENTICATED/);
  assert.equal(disposed, 1);
});
