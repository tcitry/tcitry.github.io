import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { build } from 'esbuild';

const bundle=await build({
  entryPoints:['worker/lib/index-now.ts'],platform:'node',bundle:true,write:false,format:'esm',
  define:{fetch:'globalThis.mockIndexFetch'},
});
const {indexNowRequest}=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'));

const host='yindongliang.com',origin='https://'+host;
const key='c'.repeat(32),secret='d'.repeat(64);
const proof='/indexnow-'+key+'.txt';
const endpoint='/indexnow/release';
const a='a'.repeat(64), b='b'.repeat(64);
const original=JSON.stringify([['/old/',a],['/same/',a],['/edit/',a]]);
const updated=JSON.stringify([['/new/',a],['/same/',a],['/edit/',b]]);
const marker={version:1,routeHistoryVersion:1,backend:'cloudflare',environment:'production',
  siteCommit:'1'.repeat(40),contentCommit:'2'.repeat(40),corpusHash:'3'.repeat(64)};
const sha=text=>createHash('sha256').update(text).digest('hex');

function fixture(t,stage='production') {
  const sql=new DatabaseSync(':memory:');
  t.after(()=>{sql.close();delete globalThis.mockIndexFetch;});
  for (const name of ['0001_environment','0002_application'])
    sql.exec(readFileSync(new URL('../migrations/'+name+'.sql',import.meta.url),'utf8'));
  sql.prepare('INSERT INTO backend_environment VALUES(1,?)').run(stage);
  sql.prepare("INSERT INTO index_now VALUES('fixture',1.25,?,?,?,'',0,'baseline',0,100)")
    .run(host,key,original);
  const row=()=>({...sql.prepare('SELECT * FROM index_now').get()});
  const DB={
    withSession(mode){assert.equal(mode,'first-primary');return this;},
    prepare(query){
      const statement=sql.prepare(query);
      return {bind:(...args)=>({
        first:async()=>statement.get(...args)??null,
        run:async()=>({meta:statement.run(...args)}),
      })};
    },
  };
  const env={DB, SITE_ORIGIN:origin, APP_ENV:'production', SIDE_EFFECTS_ENABLED:'true',
    INDEXNOW_TARGET:'cloudflare',INDEXNOW_RELEASE_SECRET:secret};
  const live={pages:updated,marker:JSON.stringify(marker),proof:key,code:200};
  const calls=[],posts=[];
  const request=(path,init={},config={})=>indexNowRequest(new Request(origin+path,init),{...env,...config});
  const publish=({time=Date.now(),marker=live.marker,pages=live.pages,headers,body,config,path=endpoint}={})=>{
    const signed=[time,sha(marker),sha(pages)].join(':');
    const signature=createHmac('sha256',secret).update(signed).digest('hex');
    return request(path,{method:'POST',body,headers:{
      'x-indexnow-release':signed,'x-indexnow-signature':signature,...headers,
    }},config);
  };
  globalThis.mockIndexFetch=async(url,opts)=>{
    calls.push({url,opts});
    const path=new URL(url).pathname;
    const override=await live.onFetch?.(path);
    if (override) return override;
    if (url.startsWith(origin+'/blog-release.json?verify=')) return new Response(live.marker);
    if (url.startsWith(origin+'/indexnow-pages.json?verify=')) return new Response(live.pages);
    if (url===origin+proof) return new Response(live.proof);
    if (url!=='https://api.indexnow.org/indexnow') throw Error('UNEXPECTED_REQUEST');
    posts.push(JSON.parse(opts.body));
    return new Response(null,{status:live.code});
  };
  return {sql,row,live,calls,posts,request,publish,env};
}

test('exact production key is available on GET and HEAD only, including while a lease is active',async t=>{
  const {request,calls,sql}=fixture(t);
  sql.prepare('UPDATE index_now SET expires=?,lease=?').run(Date.now()+100000,'held');
  for (const method of ['GET','HEAD']) {
    const response=await request(proof,{method},{INDEXNOW_RELEASE_SECRET:undefined});
    assert.equal(response.status,200);
    assert.equal(await response.text(),method==='HEAD'?'':key);
    assert.equal(response.headers.get('cache-control'),'no-store');
    assert.equal(response.headers.get('x-robots-tag'),'noindex');
    assert.equal(response.headers.get('content-type'),'text/plain; charset=utf-8');
  }
  for (const [path,method] of [[proof,'POST'],[proof+'?value=x','GET'],[proof.toUpperCase(),'GET'],
    ['/indexnow-'+a.slice(0,32)+'.txt','GET'],['/indexnow/verify','POST'],[endpoint,'GET']]) {
    const res=await request(path,{method});
    assert.equal(res.status,404);
    assert.equal(await res.text(),'');
  }
  assert.equal(calls.length,0);
});

test('preview, shadow, offline, wrong database and foreign origin cannot contact the live site or mutate a checkpoint',async t=>{
  const {request,publish,calls,row,env}=fixture(t,'preview');
  const before=row();
  for (const config of [{APP_ENV:'preview'},{APP_ENV:'dev'},{SIDE_EFFECTS_ENABLED:'false'},
    {SITE_ORIGIN:'https://other.invalid'},{INDEXNOW_TARGET:'shadow'},{INDEXNOW_TARGET:undefined}]) {
    assert.equal((await publish({config})).status,404);
    assert.equal((await request(proof,{},config)).status,404);
  }
  assert.equal((await indexNowRequest(new Request('https://other.invalid'+proof),env)).status,404);
  assert.equal((await publish()).status,503);
  assert.equal((await request(proof)).status,404);
  assert.equal(calls.length,0);
  assert.deepEqual(row(),before);
});

test('release authenticates exactly the sealed pair and timestamp and rejects extra input',async t=>{
  const {row,calls,publish,live}=fixture(t);
  const before=row();
  for (const input of [{time:Date.now()-60001},{time:Date.now()+90000},
    {config:{INDEXNOW_RELEASE_SECRET:undefined}},{config:{INDEXNOW_RELEASE_SECRET:'invalid'}},
    {headers:{'x-indexnow-signature':b}},{headers:{'x-indexnow-release':'bad'}},
    {headers:{'x-indexnow-release':Date.now()+':'+sha(live.marker)+':'+sha(original)}},
    {body:'https://arbitrary.invalid/'}]) {
    assert.equal((await publish(input)).status,403);
  }
  assert.equal((await publish({path:endpoint+'?test=1'})).status,404);
  assert.equal(calls.length,0);
  assert.deepEqual(row(),before);
});

test('an explicitly empty HTTP stream is accepted, but a body disguised as an empty request is rejected',async t=>{
  const {publish,posts,calls}=fixture(t);
  const headers={'content-length':'0'};
  assert.equal((await publish({headers,body:'malformed'})).status,403);
  assert.equal((await publish({headers:{'content-length':'1'}})).status,403);
  assert.equal(calls.length,0);
  assert.equal((await publish({headers,body:new Uint8Array()})).status,200);
  assert.equal(posts.length,1);
});

test('a missing, foreign, malformed or actively leased legacy row cannot be reinitialised',async t=>{
  const {sql,calls,publish,row}=fixture(t);
  for (const [hostValue,proofValue,expiry,code] of [
    [host,key,Date.now()+90000,409], [host,'malformed',0,503], ['elsewhere.invalid',key,0,503],
  ]) {
    sql.prepare('UPDATE index_now SET lease=?,expires=?,host=?,key=?').run('legacy',expiry,hostValue,proofValue);
    const before=row();
    assert.equal((await publish()).status,code);
    assert.deepEqual(row(),before);
  }
  sql.exec('DELETE FROM index_now');
  assert.equal((await publish()).status,503);
  assert.deepEqual(row(),{});
  assert.deepEqual(calls,[]);
});

test('sealed production marker and complete canonical URL list are checked before acquiring the lease',async t=>{
  const {row,publish,posts,live}=fixture(t);
  const before=row();
  assert.equal((await publish({pages:original})).status,503);
  assert.equal((await publish({marker:'wrong'})).status,503);
  for (const patch of [{environment:'preview'},{backend:undefined},{version:2},{contentCommit:'bad'},{corpusHash:'bad'}]) {
    live.marker=JSON.stringify({...marker,...patch});
    assert.equal((await publish()).status,503);
  }
  live.marker=JSON.stringify(marker);
  for (const path of ['//elsewhere.invalid/','/a?x/','/a#x/','/a/../b/','/a\\b/','/no-slash','/../']) {
    live.pages=JSON.stringify([[path,a]]);
    assert.equal((await publish()).status,503);
  }
  for (const pages of ['[]','{',' '.repeat(900001),JSON.stringify([['/',a],['/',b]]),
     JSON.stringify([['/','invalid']]),JSON.stringify([['/',a,'extra']])]) {
    live.pages=pages;
    assert.equal((await publish()).status,503);
  }
  live.pages=updated;
  live.onFetch=()=>new Response(null,{status:302,headers:{location:'https://elsewhere.invalid/'}});
  assert.equal((await publish()).status,503);
  assert.deepEqual(row(),before);
  assert.equal(posts.length,0);
});

for (const code of [200,202]) test('HTTP '+code+' advances only acknowledged changes and keeps the original identity',async t=>{
  const {row,publish,calls,posts,sql,live}=fixture(t);
  sql.exec("UPDATE index_now SET expires=1,lease='expired-old-lease'");
  live.code=code;
  const res=await publish({headers:{authorization:'visitor',cookie:'session=private'}});
  assert.equal(res.status,200);
  const status=code===200?'HTTP 200':'HTTP 202 (key validation pending)';
  assert.equal(await res.text(),'IndexNow: '+status+', 3 changed URLs, 3 public pages');
  assert.deepEqual(posts,[{host,key,keyLocation:origin+proof,
    urlList:[origin+'/old/',origin+'/edit/',origin+'/new/']}]);
  assert.ok(calls.every(({opts})=>opts.signal && opts.redirect==='manual' &&
    Object.keys(opts.headers??{}).every(k=>k==='content-type')));
  const checkpoint=row();
  assert.deepEqual(checkpoint,{id:'fixture',creation_time:1.25,host,key,snapshot:updated,
    status,count:3,updated_at:checkpoint.updated_at,expires:0,lease:''});
  assert.ok(checkpoint.updated_at>100);
  live.pages=JSON.stringify(JSON.parse(updated).reverse());
  assert.equal(await (await publish()).text(),'IndexNow: unchanged, 0 changed URLs, 3 public pages');
  assert.equal(row().snapshot,updated);
  assert.equal(row().count,0);
  assert.equal(posts.length,1);
});

test('proof, timeout, redirect, provider and released-version failures never advance the snapshot; exact retry succeeds',async t=>{
  const {row,publish,posts,live}=fixture(t);
  live.proof='wrong';
  assert.equal((await publish()).status,502);
  assert.equal(row().status,'verification-failed');
  live.proof=key;
  live.onFetch=path=>{if(path===proof)throw new DOMException('private timeout','TimeoutError');};
  assert.equal((await publish()).status,502);
  assert.equal(posts.length,0);
  live.onFetch=undefined;
  for (const code of [201,204,301,403,429,500]) {
    live.code=code;
    const res=await publish();
    assert.equal(res.status,502);
    assert.equal(await res.text(),'');
    assert.equal(row().status,'HTTP '+code);
    assert.equal(row().snapshot,original);
    assert.equal(row().expires,0);
  }
  live.code=200;
  live.onFetch=path=>{if(path==='/indexnow')live.marker+=' ';};
  assert.equal((await publish()).status,502);
  assert.equal(row().status,'release-changed');
  assert.equal(row().snapshot,original);
  live.onFetch=undefined;
  assert.equal((await publish()).status,200);
  assert.equal(row().snapshot,updated);
  assert.ok(posts.every(item=>JSON.stringify(item)===JSON.stringify(posts[0])));
});

test('changed marker or page list during key validation is detected before submission',async t=>{
  const {publish,posts,live,row}=fixture(t);
  for (const field of ['marker','pages']) {
    live.onFetch=path=>{if(path===proof)live[field]+=' ';};
    assert.equal((await publish()).status,502);
    assert.equal(row().status,'release-changed');
    assert.equal(row().snapshot,original);
    assert.equal(row().lease,'');
  }
  assert.deepEqual(posts,[]);
});

test('one atomic 120 second lease serializes concurrent releases',async t=>{
  const {row,publish,posts,live}=fixture(t);
  const entered=Promise.withResolvers(),resume=Promise.withResolvers();
  live.onFetch=async path=>{if(path===proof){entered.resolve();await resume.promise;}};
  const first=publish();
  await entered.promise;
  const pending=row();
  assert.match(pending.lease,/^[a-z0-9-]{36}$/);
  assert.ok(Math.abs(pending.expires-Date.now()-120000)<1500);
  const second=await publish();
  assert.equal(second.status,409);
  assert.deepEqual(row(),pending);
  resume.resolve();
  assert.equal((await first).status,200);
  assert.equal(posts.length,1);
});

test('expired or replaced claims cannot send or overwrite a newer completed lease',async t=>{
  const {sql,row,publish,live,posts}=fixture(t);
  live.onFetch=path=>{if(path===proof)sql.exec('UPDATE index_now SET expires=1');};
  assert.equal((await publish()).status,409);
  assert.equal(posts.length,0);
  assert.equal(row().snapshot,original);
  live.onFetch=path=>{
    if(path==='/indexnow')sql.exec("UPDATE index_now SET lease='newer',status='current'");
  };
  assert.equal((await publish()).status,409);
  assert.equal(posts.length,1);
  assert.equal(row().status,'current');
  assert.equal(row().lease,'newer');
  assert.equal(row().snapshot,original);
});

test('a corrupt old checkpoint and a delta above 10000 URLs stay retriable without partial sends',async t=>{
  const {sql,row,publish,live,posts}=fixture(t);
  sql.exec("UPDATE index_now SET snapshot='[]'");
  assert.equal((await publish()).status,502);
  assert.equal(row().status,'checkpoint-invalid');
  const entries=(part,n)=>JSON.stringify(Array.from({length:n},(_,i)=>['/'+part+i+'/',a]));
  const previous=entries('x',5001);
  sql.prepare('UPDATE index_now SET snapshot=?').run(previous);
  live.pages=entries('y',5000);
  assert.equal((await publish()).status,502);
  assert.equal(row().snapshot,previous);
  assert.equal(row().status,'batch-too-large');
  assert.equal(row().count,10001);
  assert.equal(posts.length,0);
  live.pages=entries('y',4999);
  assert.equal((await publish()).status,200);
  assert.equal(posts.length,1);
  assert.equal(posts[0].urlList.length,10000);
});

test('ASSETS binding reads sealed release metadata with zero loopback fetches and rejects shadowed routes',async t=>{
  const {row,publish,calls,posts,live}=fixture(t);
  const assetCalls=[];
  const makeAssets=(shadow=null)=>({
    async fetch(request) {
      const pathname=new URL(request.url).pathname;
      assetCalls.push(pathname);
      if (shadow && pathname===shadow) return new Response('shadowed',{status:200});
      if (pathname==='/blog-release.json') return new Response(live.marker,{status:200});
      if (pathname==='/indexnow-pages.json') return new Response(live.pages,{status:200});
      return new Response('not found',{status:404});
    },
  });
  const ok=await publish({config:{ASSETS:makeAssets()}});
  assert.equal(ok.status,200);
  assert.equal(await ok.text(),'IndexNow: HTTP 200, 3 changed URLs, 3 public pages');
  assert.equal(posts.length,1);
  // Only the external IndexNow API call leaves the Worker; zero loopback fetches.
  assert.deepEqual(calls.map(c=>c.url),['https://api.indexnow.org/indexnow']);
  assert.ok(assetCalls.includes('/blog-release.json'));
  assert.ok(assetCalls.includes('/indexnow-pages.json'));
  assert.ok(assetCalls.includes(proof));
  assert.ok(assetCalls.includes('/indexnow/release'));
  assert.equal(row().snapshot,updated);

  for (const shadowed of [proof,'/indexnow/release']) {
    const prevSnapshot=row().snapshot;
    live.pages=JSON.stringify([['/new/',b],['/same/',a],['/edit/',b]]);
    const blocked=await publish({config:{ASSETS:makeAssets(shadowed)}});
    assert.equal(blocked.status,502);
    assert.equal(row().status,'verification-failed');
    assert.equal(row().snapshot,prevSnapshot);
    assert.equal(posts.length,1);
  }
});
