import assert from 'node:assert/strict';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {runInNewContext} from 'node:vm';
import {build} from 'esbuild';
import {siteOrigin} from '../src/lib/public-url.mjs';

// Exercise the shipped router and parser without building the corpus. Only the
// two generated maps are replaced. The VM has no host fetch implementation.
const {outputFiles}=await build({
  absWorkingDir:fileURLToPath(new URL('../',import.meta.url)),
  entryPoints:['worker/index.ts'],bundle:true,write:false,format:'iife',globalName:'entry',
  plugins:[{name:'route-maps',setup(builder) {
    builder.onResolve({filter:/^\.\.\/dist\/route-(?:redirects|retirements)\.json$/},
      args=>({path:args.path,namespace:'fixture'}));
    builder.onLoad({filter:/.*/,namespace:'fixture'},()=>({loader:'json',contents:'{}'}));
  }}],
});

const preview='https://isolated-preview.invalid';
const foreign='https://other.invalid';
const stages=[['production',siteOrigin],['preview',preview]];
const release='/indexnow/release';
const key='a'.repeat(32);
const proof='/indexnow-'+key+'.txt';
const signed={'x-indexnow-release':['1700000000000','b'.repeat(64),'c'.repeat(64)].join(':'),
  'x-indexnow-signature':'d'.repeat(64)};
const credentials={authorization:'Bearer synthetic',cookie:'reader=fixture',referer:foreign+'/private',
  'user-agent':'fixture-crawler','cf-connecting-ip':'192.0.2.4'};
const publish={method:'POST',headers:{...signed,...credentials}};
const assistant='/api/v1/assistant/sendMessage';
const unsubscribe='/email/unsubscribe';
const token='ef'.repeat(24);
const query='?token='+token+'&category=commentReply';
const form={method:'POST',body:'List-Unsubscribe=One-Click',
  headers:{...credentials,origin:foreign,'sec-fetch-site':'cross-site','content-type':'application/x-www-form-urlencoded'}};

function fixture(t,stage='production',origin=siteOrigin) {
  const calls=[],assets=[],unexpected=[];
  const forbidden=async()=>{unexpected.push('external fetch or staged email');throw Error('unexpected request');};
  const worker=runInNewContext(outputFiles[0].text+';entry.default',{
    Request,Response,URL,Headers,URLSearchParams,Uint8Array,TextDecoder,AbortSignal,fetch:forbidden,
  });
  t.after(()=>assert.deepEqual(unexpected,[]));
  const env={
    BLOG_BACKEND:'cloudflare',BLOG_STAGE:stage,BLOG_SITE_ORIGIN:origin,
    // Deliberately leave stale configuration in place to catch fallback or dual writes.
    PUBLIC_CONVEX_URL:'https://fixture.convex.cloud',EMAIL_RELAY_ONLY:'true',
    EMAIL_BACKEND:{fetch:forbidden},A7S_SECRET_KEY:'synthetic',
    BACKEND:{async fetch(request) {
      calls.push(request);
      return state.respond(request);
    }},
    ASSETS:{async fetch(request) {
      assets.push(request);
      return new Response(request.method==='HEAD'?null:'static');
    }},
  };
  const state={
    env,calls,assets,respond:()=>new Response(null,{status:204}),
    request:(path,init={},host=origin)=>worker.fetch(new Request(host+path,init),env,{
      waitUntil(){unexpected.push('background task');},
    }),
  };
  return state;
}

test('production forwards only release metadata and serves proofs without visitor credentials',async t=>{
  const f=fixture(t);
  f.respond=req=>new Response(req.method==='HEAD'?null:req.method==='POST'?'accepted':key,
    {headers:{'cache-control':'no-store','x-robots-tag':'noindex'}});
  const result=await f.request(release,publish);
  assert.equal(await result.text(),'accepted');
  const [hook]=f.calls;
  assert.equal(hook.url,siteOrigin+release);
  assert.equal(hook.method,'POST');
  assert.equal(hook.body,null);
  assert.equal(hook.redirect,'manual');
  assert.deepEqual(Object.fromEntries(hook.headers),signed);
  const empty={...publish,body:'',headers:{...signed,'content-length':'0'}};
  assert.equal((await f.request(release,empty)).status,200);
  assert.equal(f.calls.at(-1).body,null);
  assert.equal((await f.request(release,{...empty,body:'x'})).status,404);
  for (const method of ['GET','HEAD']) {
    const response=await f.request(proof,{method,headers:publish.headers});
    assert.equal(response.status,200);
    assert.equal(response.headers.get('cache-control'),'no-store');
    assert.equal(response.headers.get('x-robots-tag'),'noindex');
    assert.equal(await response.text(),method==='HEAD'?'':key);
    const req=f.calls.at(-1);
    assert.equal(req.url,siteOrigin+proof);
    assert.equal(req.method,method);
    assert.equal(req.body,null);
    assert.equal(req.redirect,'manual');
    assert.deepEqual([...req.headers],[]);
  }
  assert.equal(f.calls.length,4);
  assert.deepEqual(f.assets,[]);
});

test('production verification can fetch the sealed release and page inventory from static assets',async t=>{
  const f=fixture(t);
  for (const path of ['/blog-release.json','/indexnow-pages.json']) {
    const result=await f.request(path+'?verify=sealed');
    assert.equal(result.status,200);
    assert.equal(await result.text(),'static');
    assert.equal(new URL(f.assets.at(-1).url).pathname,path);
  }
  assert.equal(f.assets.length,2);
  assert.deepEqual(f.calls,[]);
});

test('legacy APIs, malformed IndexNow requests, crawler rewrites and preview submissions stay closed',async t=>{
  for (const [stage,origin] of stages) {
    const f=fixture(t,stage,origin);
    for (const [path,init] of [
      ['/api/chat',{method:'POST'}],['/api/internal/retrieve',{method:'POST'}],
      ['/indexnow/verify',{method:'POST',body:key}],[release+'/',publish],
      [release,{}],[release+'?url=test',publish],[release,{...publish,body:'injected'}],
      [release,{...publish,headers:{...signed,upgrade:'websocket'}}],
      [proof,{method:'POST'}],[proof+'?q=1',{}],[proof,{headers:{upgrade:'websocket'}}],
      ['/indexnow-'+key.toUpperCase()+'.txt',{}],['/indexnow-short.txt',{}],
      ['/_a7s'+proof,{headers:credentials}],['/_a7s/api/v1/health',{headers:credentials}],
      ...(stage==='preview'?[[release,publish],[proof,{}],[proof,{method:'HEAD'}]]:[]),
    ]) {
      const response=await f.request(path,init);
      assert.equal(response.status,404,path);
      assert.match(response.headers.get('cache-control'),/no-store/);
    }
    assert.deepEqual(f.calls,[]);
    assert.deepEqual(f.assets,[]);
  }
});

test('wrong deployment, foreign hosts and invalid stage bindings cannot reach any writer',async t=>{
  for (const [stage,origin,host] of [
    ['production',siteOrigin,foreign],['preview',preview,siteOrigin],['preview',preview,foreign],
    ['production',preview,preview],['preview',siteOrigin,siteOrigin],['unknown',siteOrigin,siteOrigin],
    ['production',undefined,siteOrigin],
  ]) {
    const f=fixture(t,stage,origin);
    f.env.BLOG_SITE_ORIGIN=origin;
    for (const [path,init] of [[release,publish],[proof,{}],[assistant,{method:'POST'}],[unsubscribe+query,form]]) {
      const response=await f.request(path,init,host);
      assert.equal(response.status,404,path);
      assert.match(response.headers.get('cache-control'),/no-store/);
    }
    assert.deepEqual(f.calls,[]);
    assert.deepEqual(f.assets,[]);
  }
});

test('cross-origin requests cannot trigger release, key checks, application writes or direct email calls',async t=>{
  for (const [stage,origin] of stages) {
    const f=fixture(t,stage,origin);
    for (const headers of [{origin:foreign},{origin:'null'},{'sec-fetch-site':'cross-site'}]) {
      for (const path of [release,proof,assistant,'/api/v1/email/one-click']) {
        const response=await f.request(path,{method:path===proof?'GET':'POST',headers:{...signed,...headers}});
        assert.equal(response.status,404,path);
        assert.match(response.headers.get('cache-control'),/no-store/);
      }
    }
    assert.deepEqual(f.calls,[]);
    assert.deepEqual(f.assets,[]);
  }
});

test('backend denials, lease conflicts and failed submissions cannot become a local success or retry',async t=>{
  const f=fixture(t);
  for (const [path,status] of [[proof,404],[release,403],[release,409],[release,502]]) {
    f.respond=()=>new Response(null,{status,headers:{'cache-control':'no-store'}});
    const response=await f.request(path,path===proof?{}:publish);
    assert.equal(response.status,status);
    assert.equal(response.headers.get('cache-control'),'no-store');
    assert.equal(await response.text(),'');
  }
  assert.equal(f.calls.length,4);
  assert.deepEqual(f.assets,[]);
});

test('a missing or failed binding never falls back to another writer, static assets or a network call',async t=>{
  for (const bound of [false,true]) {
    const f=fixture(t);
    if (!bound) delete f.env.BACKEND;
    f.respond=()=>{throw Error('sensitive binding error');};
    for (const [path,init] of [[release,publish],[proof,{}],[assistant,{method:'POST'}],
      ['/api/v1/email/one-click',{method:'POST'}],[unsubscribe+query,form]]) {
      const response=await f.request(path,init);
      assert.equal(response.status,503,path);
      assert.match(response.headers.get('cache-control'),/no-store/);
      assert.equal(await response.text(),'');
    }
    assert.equal(f.calls.length,bound?5:0);
    assert.deepEqual(f.assets,[]);
  }
});

test('application requests keep their identity, bodies and event stream in their own environment',async t=>{
  for (const [stage,origin] of stages) {
    const f=fixture(t,stage,origin);
    const headers={authorization:credentials.authorization,origin,'sec-fetch-site':'same-origin',
      'content-type':'application/json'};
    const body=JSON.stringify({message:'fixture'});
    for (const path of [assistant,'/api/v1/bookmarks/set','/api/v1/reader/getReadingMark','/api/v1/email/getMine']) {
      f.respond=()=>new Response('denied',{status:401,headers:{'x-request-id':stage}});
      const response=await f.request(path,{method:'POST',headers,body});
      assert.equal(response.status,401);
      assert.equal(response.headers.get('x-request-id'),stage);
      assert.equal(await response.text(),'denied');
      const req=f.calls.at(-1);
      assert.equal(req.method,'POST');
      assert.equal(req.url,origin+path);
      assert.equal(req.headers.get('origin'),origin);
      assert.equal(req.headers.get('authorization'),credentials.authorization);
      assert.equal(await req.text(),body);
    }
    const event=new Response('data: updated\n\n',{headers:{'content-type':'text/event-stream'}});
    f.respond=()=>event;
    const stream=await f.request('/api/v1/reader/events',{headers});
    assert.equal(stream.body,event.body);
    assert.equal(stream.headers.get('content-type'),'text/event-stream');
    assert.equal(await stream.text(),'data: updated\n\n');
    assert.equal(f.calls.length,5);
    assert.deepEqual(f.assets,[]);
  }
});

test('email links keep private GETs on assets and submit one normalized POST to the selected binding',async t=>{
  for (const [stage,origin] of stages) {
    const f=fixture(t,stage,origin);
    for (const path of [unsubscribe,unsubscribe+'/']) {
      const page=await f.request(path+query,{headers:credentials});
      assert.equal(page.status,200);
      assert.match(page.headers.get('content-security-policy'),/connect-src 'self'$/);
      assert.match(page.headers.get('cache-control'),/private.*no-store/);
      const asset=f.assets.at(-1);
      assert.equal(asset.url,origin+unsubscribe+'/');
      assert.deepEqual([...asset.headers],[]);
      const response=await f.request(path+query,form);
      assert.equal(response.status,204);
      assert.equal(response.headers.get('referrer-policy'),'no-referrer');
      const req=f.calls.at(-1);
      assert.equal(req.method,'POST');
      assert.equal(req.url,origin+'/api/v1/email/one-click');
      assert.equal(req.redirect,'manual');
      assert.deepEqual([...req.headers],[['content-type','application/json']]);
      assert.deepEqual(await req.json(),{token,category:'commentReply'});
    }
    assert.equal((await f.request(unsubscribe+query+'&category=likes',form)).status,400);
    assert.equal(f.calls.length,2);
    assert.equal(f.assets.length,2);
  }
});
