// Run separately from the release build. This requires the pinned, complete
// local Git object, with exactly the same dependency lock as the candidate.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {buildBackendConfig,buildUnifiedConfig,createLocalRegistry} from '../../scripts/cloudflare-environment.mjs';
import {prepareOutbox,dispatchOutbox} from '../../worker/lib/outbox.ts';
import {openEmailToken} from '../../worker/lib/email-token.ts';
import {tokens} from './cloudflare-session.mjs';
import {installModel,waitTurns} from './chat-workerd.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
// DEV-3178 (6a4d3f8ab) is the pinned pre-consolidation split production rollback
// baseline matching the current package-lock.json and D1/DO/R2/outbox schema.
const previous='6a4d3f8abbd49a4ddc4f38f353b3b1c4bf5dcf00';
const generated=join(root,'.generated');
const origin='https://yindongliang.com';
const image=Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==','base64');
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const pathname='/docs/Linux/Golang/00-overview/';
const page={paginationOpts:{numItems:10,cursor:null}};
const registry=createLocalRegistry();
const pilot='isolated-v1';
const pilotFlags={BACKEND_READS_ENABLED:'true',BACKEND_WRITES_ENABLED:'true',BOOKMARK_PILOT:pilot,
  SOCIAL_PILOT:pilot,ATTACHMENT_PILOT:pilot,EMAIL_TARGET:pilot,CHAT_TARGET:pilot};
const productionFlags={BACKEND_READS_ENABLED:'true',BACKEND_WRITES_ENABLED:'true',
  SIDE_EFFECTS_ENABLED:'true',CLOUDFLARE_EMAIL_ENABLED:'false',
  CHAT_TARGET:'cloudflare',EMAIL_TARGET:'cloudflare',INDEXNOW_TARGET:'cloudflare'};
const tableNames=['bookmarks','reading_marks','text_annotations','operation_receipts','rate_limit_charges',
  'comments','comment_stats','article_likes','notifications','consultation_threads','consultation_messages',
  'attachment_uploads','comment_images','chat_directory','assistant_conversations','email_preferences','outbox'];
const safe={PATH:process.env.PATH,HOME:process.env.HOME,TMPDIR:process.env.TMPDIR,CI:'1',
  GIT_NO_LAZY_FETCH:'1',WRANGLER_SEND_METRICS:'false',CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV:'false'};

function peakInOneSecond(finishes) {
  let peak=0,first=0;
  for(let i=0;i<finishes.length;i++){
    while(finishes[i]-finishes[first]>=1000)first++;
    peak=Math.max(peak,i-first+1);
  }
  return peak;
}

// The seed and injected failures are excluded from the sampled request mix.
// Each wave includes eight or nine public reads, a write, a signed chat
// action and an HTTP opt-out, including retries of the same signed link.
async function sample(request,conversationId,DB,token) {
  const durations={read:[],write:[],action:[],http:[]};
  const failures={read:0,write:0,action:0,http:0};
  const finishes=[];
  async function timed(kind,callback) {
    const start=performance.now();
    try { await callback(); }
    catch { failures[kind]++; }
    const end=performance.now();
    durations[kind].push(end-start);
    finishes.push(end);
  }
  const summary=()=>timed('read',async()=>{
    assert.deepEqual(await request('social/comments.getSummary',{pathname},{user:null}),
      {commentCount:2,likeCount:0});
  });
  const keys=[];
  const before=await DB.prepare("SELECT count(*) n FROM rate_limit_charges WHERE name='readerWrites'").first('n');
  const begin=performance.now();
  for(let wave=0;wave<10;wave++){
    const key='/sample/'+wave+'/';
    keys.push(key);
    await Promise.all([
      ...Array.from({length:wave<5?9:8},summary),
      timed('write',async()=>{
        assert.deepEqual(await request('bookmarks/set',{pathname:key,bookmarked:true,title:'Test',
          requestId:randomUUID()},{user:'memberB'}),{bookmarked:true});
      }),
      timed('action',async()=>{
        const result=await request('assistant/listThreadMessages',{conversationId,limit:1},{sid:'phone'});
        assert.equal(result.page[0].status,'completed');
      }),
      timed('http',()=>request('email/one-click',{token,category:null},{user:null,status:204})),
    ]);
  }
  const durationMs=+(performance.now()-begin).toFixed(2);
  const oldestOutboxMs=await queueAge(DB);
  const n=finishes.length;
  const p95=arr=>+arr.sort((a,b)=>a-b)[Math.ceil(arr.length*0.95)-1].toFixed(2);
  const unexpected=Object.values(failures).reduce((n,x)=>n+x,0);
  assert.equal(n,115);
  assert.equal(unexpected,0,'Unexpected response in rehearsal load sample: '+JSON.stringify(failures));
  assert.equal((await request('email/getMine',{})).enabled,false);
  const after=await DB.prepare("SELECT count(*) n FROM rate_limit_charges WHERE name='readerWrites'").first('n');
  assert.equal(after-before,keys.length);
  const {items}=await request('bookmarks/list',{limit:20},{user:'memberB'});
  assert.deepEqual(items.map(i=>i.pathname).sort(),keys);
  assert.deepEqual((await request('bookmarks/list',{limit:20})).items,[]);
  return {n,durationMs,unexpected,p95Ms:p95(Object.values(durations).flat()),peakCompletionsInOneSecond:peakInOneSecond(finishes),
    oldestOutboxMs,
    byType:Object.fromEntries(Object.entries(durations).map(([key,arr])=>
      [key,{n:arr.length,p95Ms:p95(arr),unexpected:failures[key]}]))};
}

async function queueAge(db) {
  const oldest=await db.prepare("SELECT min(created_at) ts FROM outbox WHERE status IN ('ready','queued','inflight')")
    .first('ts');
  return oldest===null?null:Math.max(0,Date.now()-oldest);
}

// Work persisted before rollback must remain eligible afterwards. Only the
// Queue transport and clock are simulated. D1 controls the retry and claim.
async function refuse(db) {
  await prepareOutbox(db,{key:'rollback:once',kind:'rehearsal',resourceId:'fixture'}).run();
  const result=await dispatchOutbox(db,{async send(){ throw Error('QUEUE_REFUSED'); }},{enabled:true});
  assert.equal(result.failed,1);
  assert.equal(result.sent,0);
  const row=await db.prepare("SELECT next_at FROM outbox WHERE event_key='rollback:once' AND status='ready'").first();
  assert.ok(row?.next_at>0);
  return row.next_at;
}

async function resume(db,next,previousCode) {
  const {dispatchOutbox,consumeOutbox}=await import(previousCode);
  const now=()=>next;
  const options={enabled:true,now};
  const sent=[];
  const oldestOutboxMs=await queueAge(db);
  assert.ok(oldestOutboxMs!==null);
  assert.equal((await dispatchOutbox(db,{async send(message){sent.push(message);}},options)).sent,1);
  assert.equal(sent.length,1);
  let deliveries=0;
  const consume=()=>consumeOutbox(db,sent[0],async()=>{deliveries++;return 'accepted';},options);
  assert.deepEqual((await Promise.all([consume(),consume()])).sort(),['accepted','ignored']);
  assert.equal(deliveries,1);
  return {oldestOutboxMs,deliveries};
}

async function stagePrevious(dir) {
  const git=args=>execFileSync('git',args,{cwd:root,env:safe,maxBuffer:16*1024*1024});
  assert.equal(sha(git(['show',previous+':package-lock.json'])),sha(await readFile(join(root,'package-lock.json'))),
    'Rebuild the previous version with its original lock before rehearsing rollback');
  const input=git(['archive','--format=tar','--prefix=previous/',previous,'worker','src/lib']);
  execFileSync('tar',['-xf','-'],{cwd:dir,env:safe,input});
}

async function stageAssets(dir) {
  const assetsDir=join(dir,'assets');
  await mkdir(join(assetsDir,'404'),{recursive:true});
  await mkdir(join(assetsDir,'email/unsubscribe'),{recursive:true});
  await writeFile(join(assetsDir,'index.html'),'<!doctype html><title>Home</title><h1>LYon</h1>',{mode:0o600});
  await writeFile(join(assetsDir,'404/index.html'),'<!doctype html><title>404</title>Missing',{mode:0o600});
  await writeFile(join(assetsDir,'email/unsubscribe/index.html'),'<!doctype html><title>Unsubscribe</title>退订',{mode:0o600});
  await writeFile(join(assetsDir,'blog-release.json'),JSON.stringify({
    version:1,routeHistoryVersion:1,backend:'cloudflare',environment:'production',
    siteCommit:'1'.repeat(40),contentCommit:'2'.repeat(40),corpusHash:'3'.repeat(64),
  }),{mode:0o600});
  await writeFile(join(assetsDir,'indexnow-pages.json'),JSON.stringify([['/', 'a'.repeat(64)]]),{mode:0o600});
  await writeFile(join(assetsDir,'route-redirects.json'),JSON.stringify({'/old-link':'/'}),{mode:0o600});
  await writeFile(join(assetsDir,'route-retirements.json'),JSON.stringify({'/retired/':410}),{mode:0o600});
}

// Verify transitional split topology: legacy site Worker (worker/lib/site-router
// with unified:false) forwarding to the real backend Worker via a Cloudflare
// Service Binding (BACKEND) — zero mocked BACKEND.fetch().
async function verifyTransitionalSplit(createTestHarness,dir,kind,label) {
  const backendWorker=registry.production.worker;
  const siteName='tcitry-blog-site-rehearsal';
  const auth=tokens(registry.production.clerkIssuer,origin);
  const vars={
    SITE_ORIGIN:origin,BLOG_SITE_ORIGIN:origin,CLERK_JWT_KEY:auth.key,CLERK_PRO_PLAN_SLUG:'pro',
    CONSULTATION_ADMIN_TOKEN_IDENTIFIER:registry.production.clerkIssuer+'|author',
    ...productionFlags,
    EMAIL_TOKEN_KEY:randomBytes(32).toString('hex'),CLOUDFLARE_ACCOUNT_ID:'f'.repeat(32),
    CLOUDFLARE_API_TOKEN:'test-token-value-not-a-real-credential',
    AI_SEARCH_PUBLIC_URL:'https://fixture.search.ai.cloudflare.com/search',
  };
  const backendEntry=await entry(dir,kind,vars,kind==='previous',label);
  const siteEntryPath=join(dir,`site-${label}.ts`);
  await writeFile(siteEntryPath,`
    import redirects from './assets/route-redirects.json';
    import retirements from './assets/route-retirements.json';
    import { handleSiteRequest } from '../../worker/lib/site-router';
    export default {
      fetch(request, env, ctx) {
        return handleSiteRequest(request, env, ctx, { redirects, retirements, unified: false });
      },
    };
  `,{flag:'wx',mode:0o600});
  const siteConfigPath=join(dir,`site-${label}.json`);
  await writeFile(siteConfigPath,JSON.stringify({
    name:siteName,
    main:`./site-${label}.ts`,
    compatibility_date:'2026-10-01',
    compatibility_flags:['nodejs_compat','global_fetch_strictly_public'],
    assets:{binding:'ASSETS',directory:'./assets',html_handling:'force-trailing-slash',run_worker_first:['/api/*','/email/unsubscribe*','/indexnow*','/agents/*']},
    services:[{binding:'BACKEND',service:backendWorker}],
    vars:{BLOG_BACKEND:'cloudflare',BLOG_STAGE:'production',BLOG_SITE_ORIGIN:origin},
  }),{flag:'wx',mode:0o600});
  const harness=createTestHarness({root:dir,workers:[backendEntry,{configPath:siteConfigPath}]});
  try {
    await harness.listen();
    const backend=harness.getWorker(backendWorker);
    const site=harness.getWorker(siteName);
    await backend.applyD1Migrations('DB');
    const {DB}=await backend.getEnv();
    await DB.prepare("INSERT INTO backend_environment VALUES(1,'production')").run();
    const home=await site.fetch(origin+'/');
    assert.equal(home.status,200,label+' home');
    assert.equal((await site.fetch(origin+'/old-link',{redirect:'manual'})).status,301,label+' redirect');
    assert.equal((await site.fetch(origin+'/retired/',{redirect:'manual'})).status,410,label+' retired');
    assert.equal((await site.fetch(origin+'/indexnow-pages.json')).status,200,label+' indexnow-pages');
    assert.equal((await site.fetch(origin+'/agents/anything')).status,404,label+' agents');
    const health=await site.fetch(origin+'/api/v1/health');
    assert.equal(health.status,200,label+' health');
    assert.equal(health.headers.get('x-backend-compat'),'prod-v2',label+' compat header');
    return {label,ok:true,home:200,redirect:301,retired:410,health:200,compat:health.headers.get('x-backend-compat')};
  } finally {
    await harness.close();
  }
}

// Use the actual production route gates on the unified Worker. Even if
// developer pilot flags are supplied by mistake, they must not authorize
// the development path.
async function productionGuard(createTestHarness,dir) {
  const config=buildUnifiedConfig('production',registry);
  config.main='../../worker/unified.ts';
  config.assets.directory='./assets';
  config.d1_databases[0].migrations_dir=join(root,'migrations');
  // Provide virtual imports? Use a thin wrapper referencing staged route maps.
  const guardEntry=join(dir,'guard-unified.ts');
  await writeFile(guardEntry,`
    import redirects from './assets/route-redirects.json';
    import retirements from './assets/route-retirements.json';
    import { handleBackendFetch, handleBackendQueue, handleBackendScheduled } from '../../worker/lib/backend-handler';
    import { handleSiteRequest } from '../../worker/lib/site-router';
    export { ChatSession } from '../../worker/chat/session';
    export { RealtimeRoom } from '../../worker/lib/bookmark-room';
    export default {
      fetch(req, env, ctx) {
        return handleSiteRequest(req, env, ctx, { redirects, retirements, unified: true, invokeBackend: handleBackendFetch });
      },
      queue: handleBackendQueue,
      scheduled: handleBackendScheduled,
    };
  `,{flag:'wx',mode:0o600});
  config.main='./guard-unified.ts';
  const configPath=join(dir,'production.json');
  await writeFile(configPath,JSON.stringify(config),{flag:'wx',mode:0o600});
  const harness=createTestHarness({root:dir,workers:[{configPath}]});
  const worker=()=>harness.getWorker(config.name);
  const api=origin+'/api/v1/';
  try {
    await harness.listen();
    await worker().applyD1Migrations('DB');
    const {DB}=await worker().getEnv();
    await DB.prepare("INSERT INTO backend_environment VALUES(1,'production')").run();
    // Without SITE_ORIGIN, the unified Worker fails closed even on /health.
    assert.equal((await worker().fetch(api+'health')).status,404);
    await harness.update({root:dir,workers:[{configPath,vars:{SITE_ORIGIN:origin,BLOG_SITE_ORIGIN:origin}}]});
    assert.equal((await worker().fetch(api+'health')).status,200);
    assert.equal((await worker().fetch(api+'me/membership')).status,404);
    assert.equal((await worker().fetch(origin+'/agents/anything')).status,404);
    assert.equal((await worker().fetch(origin+'/indexnow-pages.json')).status,200);
    assert.equal((await worker().fetch(origin+'/indexnow/release',{method:'POST'})).status,404);
    await harness.update({root:dir,workers:[{configPath,vars:{...pilotFlags,SITE_ORIGIN:origin,BLOG_SITE_ORIGIN:origin}}]});
    assert.equal((await worker().fetch(api+'me/membership')).status,503);
    for (const route of ['bookmarks/set','reader/setReadingMark','social/comments.add',
        'attachments/comment','assistant/sendMessage','email/updateMine']) {
      const result=await worker().fetch(api+route,{method:'POST',headers:{origin}});
      assert.equal(result.status,404,route);
      await result.body?.cancel();
    }
    const {DB:target}=await worker().getEnv();
    assert.equal(await target.prepare('SELECT count(*) n FROM operation_receipts').first('n'),0);
    return 'closed';
  } finally { await harness.close(); }
}

async function entry(dir,kind,vars,rollback,suffix='') {
  const name=(rollback?'rollback':'reload')+'-'+kind+(suffix?'-'+suffix:'');
  const isPrevious=kind==='previous';
  const config=isPrevious?buildBackendConfig('production',registry):buildUnifiedConfig('production',registry);
  config.main='./'+name+'.ts';
  config.d1_databases[0].migrations_dir=join(root,'migrations');
  if(!isPrevious) config.assets.directory='./assets';
  Object.assign(config.vars,vars,isPrevious?{}:{BLOG_SITE_ORIGIN:origin});
  const configPath=join(dir,name+'.json');
  await writeFile(configPath,JSON.stringify(config),{flag:'wx',mode:0o600});
  // Only this disposable wrapper replaces inference and simulates a lost
  // response after R2 committed the bytes. All API and site handlers are unchanged.
  const code=isPrevious?`
    import backend from './previous/worker/backend';
    export {RealtimeRoom, ChatSession} from './previous/worker/backend';
    (${installModel.toString()})();
    let failOnce=false;
    export default {...backend,async fetch(req,env,ctx) {
      const response=await backend.fetch(req,env,ctx);
      return new Response(response.body,{status:response.status,
        headers:{...Object.fromEntries(response.headers),'x-rehearsal-build':'${kind}'}});
    }};
  `:`
    import redirects from './assets/route-redirects.json';
    import retirements from './assets/route-retirements.json';
    import { handleBackendFetch, handleBackendQueue, handleBackendScheduled } from '../../worker/lib/backend-handler';
    import { handleSiteRequest } from '../../worker/lib/site-router';
    export { ChatSession } from '../../worker/chat/session';
    export { RealtimeRoom } from '../../worker/lib/bookmark-room';
    (${installModel.toString()})();
    const realFetch=globalThis.fetch;
    globalThis.fetch=async(input,init)=>{
      const url=typeof input==='string'?input:input.url;
      if(url.startsWith('${origin}/')) throw new Error('UNEXPECTED_LOOPBACK_FETCH:'+url);
      return realFetch(input,init);
    };
    let failOnce=${kind==='candidate'};
    export default {
      async fetch(req,env,ctx) {
        let target=env;
        if(failOnce && req.method==='POST' && new URL(req.url).pathname==='/api/v1/attachments/consultation') {
          failOnce=false;
          target={...env,ATTACHMENTS:{async put(...args){
            await env.ATTACHMENTS.put(...args);
            throw new Error('R2_INTERRUPTED');
          }}};
        }
        const response=await handleSiteRequest(req,target,ctx,{
          redirects,retirements,unified:true,invokeBackend:handleBackendFetch,
        });
        return new Response(response.body,{status:response.status,
          headers:{...Object.fromEntries(response.headers),'x-rehearsal-build':'${kind}'}});
      },
      queue:handleBackendQueue,
      scheduled:handleBackendScheduled,
    };
  `;
  await writeFile(join(dir,config.main),code,{flag:'wx',mode:0o600});
  return {configPath};
}

async function exercise(createTestHarness,dir,rollback) {
  const stage='production';
  const start=performance.now();
  const {clerkIssuer:issuer,worker:name}=registry[stage];
  const auth=tokens(issuer,origin);
  const vars={
    SITE_ORIGIN:origin,CLERK_JWT_KEY:auth.key,CLERK_PRO_PLAN_SLUG:'pro',CONSULTATION_ADMIN_TOKEN_IDENTIFIER:issuer+'|author',
    ...productionFlags,
    EMAIL_TOKEN_KEY:randomBytes(32).toString('hex'),CLOUDFLARE_ACCOUNT_ID:'f'.repeat(32),
    CLOUDFLARE_API_TOKEN:'test-token-value-not-a-real-credential',
    AI_SEARCH_PUBLIC_URL:'https://fixture.search.ai.cloudflare.com/search',
  };
  const base=rollback?'previous':'baseline';
  const versions={
    [base]:await entry(dir,base,vars,rollback),
    candidate:await entry(dir,'candidate',vars,rollback),
  };
  let version=base;
  const harness=createTestHarness({root:dir,workers:[versions[version]]});
  const worker=()=>harness.getWorker(name);
  const change=async(kind,overrides={})=>{
    await harness.update({root:dir,workers:[{...versions[kind],vars:overrides}]});
    version=kind;
  };
  // Probe an actual behavioral difference between split backend (previous) and
  // unified single Worker (candidate) independently of the wrapper label.
  async function checkVersion() {
    const result=await worker().fetch(origin+'/api/v1/health');
    assert.equal(result.status,200);
    assert.deepEqual(await result.json(),{code:'OK'});
    assert.equal(result.headers.get('x-backend-compat'),'prod-v2');
    if(version==='previous') {
      assert.equal((await worker().fetch(origin+'/')).status,404);
    } else {
      assert.equal((await worker().fetch(origin+'/')).status,200);
      assert.equal((await worker().fetch(origin+'/old-link',{redirect:'manual'})).status,301);
      assert.equal((await worker().fetch(origin+'/retired/',{redirect:'manual'})).status,410);
      assert.equal((await worker().fetch(origin+'/indexnow-pages.json')).status,200);
      assert.equal((await worker().fetch(origin+'/agents/anything')).status,404);
    }
  }
  const duration=[],finishes=[],phases={};
  let rejected=0;
  const elapsed=ts=>Math.round((performance.now()-ts)*100)/100;
  async function request(route,body,options={}) {
    const {status=200,user='memberA',sid='desktop',aud='blog-api-'+stage,upload=false}=options;
    const token=user && auth.sign({sub:user,sid,aud,preferred_username:'Example',email:'fixture@example.invalid',email_verified:true});
    const begin=performance.now();
    const response=await worker().fetch(origin+'/api/v1/'+route,{
      method:body===undefined?'GET':'POST',body:upload?image:JSON.stringify(body),
      headers:{origin,...(user?{authorization:'Bearer '+token}:{}),
        ...(upload?{'content-type':'image/gif','x-request-id':body}:{'content-type':'application/json'})},
    });
    assert.equal(response.status,status,version+' '+route+' expected '+status+', got '+response.status);
    assert.equal(response.headers.get('x-rehearsal-build'),version);
    assert.match(response.headers.get('cache-control'),/no-store/);
    const data=options.bytes?Buffer.from(await response.arrayBuffer()):JSON.parse((await response.text()) || 'null');
    if(status>=400) rejected++;
    else {
      duration.push(elapsed(begin));
      finishes.push(performance.now());
    }
    return data;
  }
  const chat=(action,body,status=200)=>request('assistant/'+action,body,{sid:'phone',status});
  const mark=(status,requestId=randomUUID())=>({pathname,title:'Test',status,requestId});
  const initial={pathname,title:'Article',bookmarked:true,requestId:randomUUID()};
  const count=async(table,where='')=>(await worker().getEnv()).DB
    .prepare('SELECT count(*) AS n FROM '+table+' '+where).first('n');
  const drain=async()=>{
    for(let i=0;i<60;i++) {
      if(!await count('outbox',"WHERE status='ready'") && !await count('social_pending'))return;
      await delay(50);
    }
    assert.fail('Outstanding invalidations at the rollback boundary');
  };
  async function snapshot(conversationId,removed) {
    const {DB,ATTACHMENTS}=await worker().getEnv();
    const state={};
    for(const table of tableNames){
      const {results}=await DB.prepare('SELECT * FROM '+table).all();
      state[table]=sha(JSON.stringify(results.map(row=>JSON.stringify(row)).sort()));
    }
    const sql=await worker().getDurableObjectStorage('CHAT',{name:conversationId});
    state.turns=sha(JSON.stringify(await sql.exec('SELECT * FROM blog_turns ORDER BY seq')));
    state.header=sha(JSON.stringify(await sql.exec('SELECT * FROM blog_meta')));
    const deleted=await worker().getDurableObjectStorage('CHAT',{name:removed});
    assert.deepEqual(await deleted.exec('SELECT * FROM blog_turns'),[]);
    const [tombstone]=await deleted.exec('SELECT data FROM blog_meta');
    assert.equal(JSON.parse(tombstone.data).deleted,true);
    state.tombstone=sha(tombstone.data);
    const bucket=await ATTACHMENTS.list();
    assert.equal(bucket.truncated,false);
    assert.equal(bucket.objects.length,1);
    state.objects=await Promise.all(bucket.objects.map(async({key})=>{
      const bytes=await (await ATTACHMENTS.get(key)).arrayBuffer();
      assert.equal(sha(Buffer.from(bytes)),sha(image));
      return [key,sha(Buffer.from(bytes))];
    }));
    return state;
  }
  try {
    await harness.listen();
    await worker().applyD1Migrations('DB');
    const {DB}=await worker().getEnv();
    await DB.prepare('INSERT INTO backend_environment VALUES(1,?)').bind(stage).run();
    for(const u of ['memberA','memberB','author'])
      await DB.prepare("INSERT INTO identity_map VALUES(?,?,?,'import',0)").bind(issuer,u,issuer+'|'+u).run();
    await DB.prepare("INSERT INTO social_runtime VALUES(1,'production')").run();
    await DB.prepare("INSERT INTO email_runtime VALUES(1,'active',1)").run();
    await checkVersion();
    assert.equal((await request('me/membership')).isPro,true);
    assert.equal((await request('me/consultation-role',undefined,{user:'author'})).isAdmin,true);
    await request('me/membership',undefined,{user:'missing',status:403});
    await request('me/membership',undefined,{aud:'convex',status:401});
    await request('bookmarks/set',initial);
    await request('reader/setReadingMark',mark('later'));
    const {id}=await request('reader/createTextAnnotation',{pathname,title:'Fixture',type:'note',quote:'sample',
      note:'delete on candidate',prefix:'start',suffix:'end',requestId:randomUUID()});
    const removed=await chat('createConversation',{requestId:randomUUID()});
    await chat('sendMessage',{conversationId:removed,prompt:'remove this turn',requestId:randomUUID()});
    await waitTurns(chat,removed,'completed');
    await drain();
    phases.seedMs=elapsed(start);
    const cut=performance.now();
    // The operator freezes admission, including writes attempted from old
    // pages. Check no receipt was created before accepting candidate writes.
    const receipts=await count('operation_receipts');
    await change(base,{BACKEND_WRITES_ENABLED:'false'});
    await request('bookmarks/set',{...initial,requestId:randomUUID(),bookmarked:false},{status:404});
    await request('assistant/sendMessage',{conversationId:removed,prompt:'late',requestId:randomUUID()},{status:404});
    assert.equal(await count('operation_receipts'),receipts);
    await change('candidate',{APP_ENV:'preview'});
    // Unified outer gate rejects APP_ENV='preview' on the production origin with 404 before D1.
    await request('me/membership',undefined,{status:404});
    await change('candidate');
    await checkVersion();
    assert.equal((await request('bookmarks/get',{pathname})).bookmarked,true);
    phases.freezeAndSwitchMs=elapsed(cut);
    const writes=performance.now();
    await request('bookmarks/set',{...initial,bookmarked:false,requestId:randomUUID()});
    await request('reader/setReadingMark',mark('read'));
    await request('reader/deleteTextAnnotation',{id,requestId:randomUUID()});
    await chat('deleteConversation',{conversationId:removed});
    const conversationId=await chat('createConversation',{requestId:randomUUID()});
    const prompt={conversationId,prompt:'private-prompt',requestId:randomUUID()};
    await request('assistant/sendMessage',prompt);
    const turn=await waitTurns(chat,conversationId,'completed');
    assert.equal(turn.answer,'可见回答0完成');
    const uploadId=randomUUID();
    await request('attachments/consultation',uploadId,{upload:true,status:503});
    assert.equal(await count('attachment_uploads',"WHERE state='staging'"),1);
    assert.equal(await count('comment_images'),0);
    const {imageId}=await request('attachments/consultation',uploadId,{upload:true,status:201});
    assert.equal(await count('attachment_uploads',"WHERE state='ready'"),1);
    const threadId=await request('social/consultations.start',{title:'Rehearsal',content:'private message',
      requestId:randomUUID(),imageIds:[imageId]});
    const first=await request('social/comments.add',{pathname,body:'first',requestId:randomUUID()});
    const reply={pathname,parentId:first,body:'second',requestId:randomUUID()};
    const commentId=await request('social/comments.add',reply,{user:'memberB'});
    const like={pathname,liked:true,requestId:randomUUID()};
    await request('social/comments.setLike',like);
    await request('social/comments.setLike',{...like,liked:false,requestId:randomUUID()});
    await request('email/updateMine',{enabled:true,newsletter:true,commentReply:true});
    const {DB:target}=await worker().getEnv();
    const owner=issuer+'|memberA';
    const envelope=await target.prepare('SELECT unsubscribe_token FROM email_preferences WHERE owner=?')
      .bind(owner).first('unsubscribe_token');
    const token=await openEmailToken(vars,owner,envelope);
    const load=await sample(request,conversationId,target,token);
    await drain();
    assert.equal(await count('notifications',"WHERE kind='comment_reply'"),1);
    assert.equal(await count('email_send_log'),0);
    assert.equal(await count('outbox',"WHERE kind='comment-reply'"),0);
    phases.candidateWritesMs=elapsed(writes);
    const nextAttempt=await refuse((await worker().getEnv()).DB);
    const before=await snapshot(conversationId,removed);
    const recovery=performance.now();
    // B: stop admitting writes after the candidate has accepted traffic.
    // Verify that a delayed client cannot modify D1, R2 or a live session,
    // while read-only inspection remains available for incident verification.
    await change('candidate',{BACKEND_WRITES_ENABLED:'false'});
    assert.equal((await request('bookmarks/get',{pathname})).bookmarked,false);
    await request('reader/setReadingMark',mark('later'),{status:404});
    await request('attachments/consultation',randomUUID(),{upload:true,status:404});
    await chat('sendMessage',{conversationId,prompt:'late',requestId:randomUUID()},404);
    await request('social/comments.add',{pathname,body:'late',requestId:randomUUID()},{status:404});
    await request('email/updateMine',{enabled:true},{status:404});
    assert.deepEqual(await snapshot(conversationId,removed),before);
    await worker().evictDurableObject('CHAT',{name:conversationId});
    // Restore only the previous production-compatible application's code. No
    // storage resets, database apply, replay of old backups or migrations here.
    await change(base,{BACKEND_WRITES_ENABLED:'false'});
    await checkVersion();
    assert.deepEqual(await snapshot(conversationId,removed),before);
    await change(base);
    await checkVersion();
    assert.equal((await request('me/membership')).isPro,true);
    assert.deepEqual(await snapshot(conversationId,removed),before);
    phases.recoverAndCompareMs=elapsed(recovery);
    const validation=performance.now();
    assert.equal((await request('reader/getReadingMark',{pathname})).status,'read');
    assert.deepEqual((await request('reader/listPageTextAnnotations',{pathname})).items,[]);
    assert.equal((await request('bookmarks/set',initial)).bookmarked,false);
    assert.equal((await request('social/comments.add',reply,{user:'memberB'})),commentId);
    await request('social/comments.setLike',like);
    assert.deepEqual(await request('social/comments.getSummary',{pathname},{user:null}),{commentCount:2,likeCount:0});
    await request('social/comments.listAdmin',page,{user:'memberB',status:403});
    await request('social/consultations.getThread',{threadId},{user:'memberB',status:404});
    assert.equal((await request('social/consultations.listMessages',{threadId,...page},{user:'author'})).page.length,1);
    await request('attachments/consultation/'+imageId,undefined,{user:'memberB',status:404});
    assert.deepEqual(await request('attachments/consultation/'+imageId,undefined,{bytes:true}),image);
    assert.equal((await request('email/getMine',{})).enabled,false);
    await chat('getConversation',{conversationId:removed},404);
    await request('assistant/listThreadMessages',{conversationId,limit:10},{user:'memberB',status:404});
    assert.equal(await chat('sendMessage',prompt),turn.id);
    assert.deepEqual(await waitTurns(chat,conversationId,'completed'),turn);
    assert.deepEqual(await snapshot(conversationId,removed),before);
    const queue=await resume((await worker().getEnv()).DB,nextAttempt,
      join(rollback?join(dir,'previous'):root,'worker/lib/outbox.ts'));
    await chat('sendMessage',{conversationId,prompt:'another turn',requestId:randomUUID()});
    const next=await waitTurns(chat,conversationId,'completed');
    assert.equal(next.answer,'可见回答1完成');
    assert.equal(await count('notifications',"WHERE kind='comment_reply'"),1);
    assert.equal(await count('chat_directory','WHERE deleted_at IS NOT NULL'),1);
    assert.equal(await count('rate_limit_charges',"WHERE name='commentUploads'"),1);
    assert.equal(await count('email_send_log'),0);
    const logs=JSON.stringify(harness.getLogs());
    assert.doesNotMatch(logs,/private-prompt|private message|test-token-value|Bearer /);
    assert.ok(!logs.includes(token));
    phases.verifyAndContinueMs=elapsed(validation);
    duration.sort((a,b)=>a-b);
    const oldest=await queueAge((await worker().getEnv()).DB);
    assert.equal(oldest,null);
    return {stage,rollback,phases,load,queue,oldestOutboxAfterDrainMs:oldest,success:duration.length,expectedDenialsAndFaults:rejected,
      peakCompletionsInOneSecond:peakInOneSecond(finishes),p95Ms:+duration[Math.ceil(0.95*duration.length)-1].toFixed(2),
      matchingTables:tableNames.length,verifiedObjects:before.objects.length,continuations:1,
      elapsedMs:elapsed(start)};
  } finally { await harness.close(); }
}

const started=performance.now();
await mkdir(generated,{recursive:true});
const dir=await mkdtemp(join(generated,'rehearse-backend-'));
try {
  for (const key of Object.keys(process.env)) if (!(key in safe)) delete process.env[key];
  Object.assign(process.env,safe,{WRANGLER_LOG_PATH:join(dir,'wrangler.log')});
  await stagePrevious(dir);
  await stageAssets(dir);
  const {createTestHarness}=await import('wrangler');
  const guard=await productionGuard(createTestHarness,dir);
  const transitional=[
    await verifyTransitionalSplit(createTestHarness,dir,'previous','prev'),
    await verifyTransitionalSplit(createTestHarness,dir,'candidate','unified'),
  ];
  const runs=[];
  for(const rollback of [false,true]) runs.push(await exercise(createTestHarness,dir,rollback));
  console.log(JSON.stringify({
    previous,
    unified:true,
    topologies:['split-previous','split-unified','unified-direct'],
    productionGuard:guard,
    transitional,
    runs,
    totalMs:Math.round(performance.now()-started),
  }));
} finally {
  await rm(dir,{recursive:true,force:true,maxRetries:4});
}
