// Real local D1 and workerd. Replace every Worker fetch at bundle time,
// including the IndexNow provider, with the in-memory fixture below.
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

async function exercise(DB, indexNowRequest) {
  const check=ok=>{if (!ok) throw Error('INDEXNOW_FIXTURE');};
  const host='yindongliang.com', origin='https://'+host;
  const key='c'.repeat(32), secret='d'.repeat(64);
  const before=JSON.stringify([['/old/',secret]]);
  const after=JSON.stringify([['/new/',secret]]);
  const marker=JSON.stringify({environment:'production',backend:'cloudflare',version:1,routeHistoryVersion:1,
    siteCommit:'a'.repeat(40),contentCommit:'b'.repeat(40),corpusHash:'e'.repeat(64)});
  const env={DB,SITE_ORIGIN:origin,APP_ENV:'production',INDEXNOW_TARGET:'cloudflare',
    INDEXNOW_RELEASE_SECRET:secret,SIDE_EFFECTS_ENABLED:'true'};
  const bytes=value=>new TextEncoder().encode(value);
  const hex=value=>Array.from(new Uint8Array(value),b=>b.toString(16).padStart(2,'0')).join('');
  const hash=async value=>hex(await crypto.subtle.digest('SHA-256',bytes(value)));
  const signed=[Date.now(),await hash(marker),await hash(after)].join(':');
  const mac=await crypto.subtle.importKey('raw',bytes(secret),{name:'HMAC',hash:'SHA-256'},false,['sign']);
  const signature=hex(await crypto.subtle.sign('HMAC',mac,bytes(signed)));
  const publish=(stream=false)=>indexNowRequest(new Request(origin+'/indexnow/release',{method:'POST',
    body:stream?new Uint8Array():undefined,headers:{'x-indexnow-release':signed,'x-indexnow-signature':signature,
      ...(stream?{'content-length':'0'}:{})}}),env);
  const row=()=>DB.prepare('SELECT * FROM index_now WHERE host=?').bind(host).first();
  await DB.prepare("INSERT INTO backend_environment VALUES (1,'production')").run();
  await DB.prepare("INSERT INTO index_now VALUES ('imported',1.5,?,?,?,'old',1,'baseline',0,1)")
    .bind(host,key,before).run();
  let submissions=0;
  globalThis.localIndexFetch=async(url,options)=>{
    check(options.redirect==='manual');
    if (url.startsWith(origin+'/blog-release.json?')) return new Response(marker);
    if (url.startsWith(origin+'/indexnow-pages.json?')) return new Response(after);
    if (url===origin+'/indexnow-'+key+'.txt') return indexNowRequest(new Request(url),env);
    check(url==='https://api.indexnow.org/indexnow');
    const {urlList}=JSON.parse(options.body);
    check(urlList.join(',')===origin+'/old/,'+origin+'/new/');
    submissions++;
    return new Response(null,{status:submissions===1?429:202});
  };
  check((await publish(true)).status===502 && (await row()).snapshot===before);
  const responses=await Promise.all([publish(),publish()]);
  check(responses.some(r=>r.status===200) && responses.every(r=>[200,409].includes(r.status)));
  check((await publish()).status===200);
  const state=await row();
  check(state.key===key && state.snapshot===after && state.lease==='' && state.expires===0 &&
    state.id==='imported' && state.status==='unchanged' && !state.count);
  return {submissions};
}

const root=fileURLToPath(new URL('../../',import.meta.url));
const dir=await mkdtemp(join(tmpdir(),'indexnow-local-'));
Object.assign(process.env,{WRANGLER_SEND_METRICS:'false',CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV:'false',
  CI:'1',WRANGLER_LOG_PATH:join(dir,'local.log')});
let harness;
try {
  const {createTestHarness}=await import('wrangler');
  const name='local-indexnow';
  const configPath=join(dir,'wrangler.json');
  const contents=`
    import {indexNowRequest} from './worker/lib/index-now';
    export default {async fetch(_, {DB}) {
      const run=${exercise.toString()};
      return Response.json(await run(DB,indexNowRequest));
    }};
  `;
  await build({stdin:{contents,resolveDir:root},define:{fetch:'globalThis.localIndexFetch'},
    format:'esm',bundle:true,platform:'browser',outfile:join(dir,'local.mjs')});
  await writeFile(configPath,JSON.stringify({
    name,main:'local.mjs',compatibility_date:'2026-09-07',workers_dev:false,preview_urls:false,
    send_metrics:false,account_id:'local-dry-run-only',d1_databases:[{
      binding:'DB',database_name:'isolated',database_id:'00000000-0000-4000-8000-000000000001',
      remote:false,migrations_dir:join(root,'migrations'),
    }],
  }),{flag:'wx',mode:0o600});
  harness=createTestHarness({root:dir,workers:[{configPath}]});
  await harness.listen();
  const worker=harness.getWorker(name);
  await worker.applyD1Migrations('DB');
  const response=await worker.fetch('/local');
  assert.equal(response.status,200);
  assert.deepEqual(await response.json(),{submissions:2});
  console.log('IndexNow local workerd and D1 import, concurrent release, provider retry and unchanged checkpoint passed.');
} finally {
  await harness?.close();
  await rm(dir,{recursive:true,force:true,maxRetries:4});
}
