import assert from 'node:assert/strict';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {build} from 'esbuild';

const bundle = await build({
  stdin:{resolveDir:process.cwd(), contents:`
    export {linkedEmail,personalEmail} from './src/components/email/worker-email';
    export {createWorkerSession} from './src/components/auth/worker-session';
  `},
  platform:'node',bundle:true,format:'esm',write:false,
});
const {linkedEmail,personalEmail,createWorkerSession} = await import(
  'data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'));

const row = {enabled:false,commentReply:false,likes:false,newComment:false,newsletter:false,
  cachedEmail:null,emailDisabled:true,isAdmin:false,commentReplyDeliveryEnabled:false};

test('a token is confined to same-origin JSON bodies and never travels with a logged-in identity', async t => {
  const input = {token:'synthetic-token'};
  const signal = new AbortController().signal;
  const calls = [];
  t.mock.method(globalThis,'fetch',async (url,init)=>{
    calls.push({url,init});
    return Response.json(null);
  });
  assert.equal(await linkedEmail('getByToken',input,signal),null);
  await assert.rejects(linkedEmail('updateByToken',input,signal), /INVALID_RESPONSE/);
  await assert.rejects(linkedEmail('../getMine',input,signal), /UNKNOWN_VIEW/);
  assert.deepEqual(calls.map(c=>c.url),['/api/v1/email/getByToken','/api/v1/email/updateByToken']);
  for (const {init} of calls) {
    assert.deepEqual(JSON.parse(init.body),input);
    assert.equal(init.method,'POST');
    assert.equal(init.mode,'same-origin');
    assert.equal(init.referrerPolicy,'strict-origin');
    assert.equal(init.cache,'no-store');
    assert.equal(init.credentials,'omit');
    assert.equal(init.redirect,'error');
    assert.equal(new Headers(init.headers).has('authorization'),false);
  }
});

test('malformed token responses, extra fields and network failures are not exposed to the page', async t => {
  let payload;
  t.mock.method(globalThis,'fetch', async () => {
    if (payload instanceof Error) throw payload;
    return payload;
  });
  const call = () => linkedEmail('getByToken',{token:'test'},new AbortController().signal);
  for (payload of [Response.json({...row,token:'sensitive'}),Response.json({...row,isAdmin:1}),
    Response.json({...row,cachedEmail:{}}),Response.json({}),new Response('sensitive',{headers:{'content-type':'application/json'}})]) {
    await assert.rejects(call(),{message:'INVALID_RESPONSE'});
  }
  for (payload of [new Error('sensitive'),Response.json({reason:'sensitive'},{status:503})]) {
    await assert.rejects(call(),{message:'UNAVAILABLE'});
  }
});

test('account reads refresh the same session once and reject changes during the response', async () => {
  let active = {userId:'reader',sessionId:'original'};
  const calls = [];
  const session = createWorkerSession({
    current:()=>active, getToken:async ({skipCache})=>skipCache?'fresh':'cached',
  },async (url,init)=>{
    calls.push({url,auth:init.headers.authorization});
    if (url.endsWith('updateMine')) active={userId:'other',sessionId:'other'};
    if (init.headers.authorization==='Bearer cached') return new Response(null,{status:401});
    return Response.json(row);
  });
  const signal = new AbortController().signal;
  await assert.rejects(session.email('getByToken',{},signal),/UNKNOWN_VIEW/);
  assert.deepEqual(await personalEmail(session,'getMine',{},signal),row);
  assert.deepEqual(calls,[{url:'/api/v1/email/getMine',auth:'Bearer cached'},{url:'/api/v1/email/getMine',auth:'Bearer fresh'}]);
  await assert.rejects(personalEmail(session,'updateMine',{enabled:false},signal),{name:'AbortError'});
  assert.equal(session.signal.aborted,true);
  assert.equal(calls.length,3);
});

test('production telemetry never initializes for either email URL or a rewritten private page', async () => {
  const source = await build({
    entryPoints:['sentry.client.config.ts'], bundle:true,platform:'node',format:'cjs', write:false,
    define:{'import.meta.env.PUBLIC_SITE_ENV':'"production"','import.meta.env.PUBLIC_SENTRY_RELEASE':'"synthetic"'},
    external:['@sentry/astro','./src/scripts/*'],
  });
  const calls=[];
  const hooks = {init:()=>calls.push('sentry'),setupProjectAnalytics:()=>calls.push('analytics'),
    breadcrumbsIntegration(){}, browserTracingIntegration(){}, replayIntegration(){}};
  const execute = (pathname,marked=false) => {
    const location = {hostname:'yindongliang.com',pathname};
    runInNewContext(source.outputFiles[0].text, {location, window:{location},require:()=>hooks,
      document:{documentElement:{hasAttribute:name=>marked && name==='data-private-email'}}});
  };
  execute('/email/unsubscribe/');
  execute('/email/unsubscribe');
  execute('/rewritten/',true);
  assert.deepEqual(calls,[]);
  execute('/posts/example/');
  assert.deepEqual(calls,['sentry','analytics']);
});
