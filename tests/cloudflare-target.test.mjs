import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { assertBuildsTriggerAlignment, assertCloudflareTarget } from '../scripts/lib/cloudflare-target.mjs';
import { createLocalRegistry, buildBackendConfig } from '../scripts/cloudflare-environment.mjs';

const env={CLOUDFLARE_ACCOUNT_ID:'f'.repeat(32),CLOUDFLARE_API_TOKEN:'private-fixture'};
const prefix='https://api.cloudflare.com/client/v4/accounts/'+env.CLOUDFLARE_ACCOUNT_ID;

function fixture(t,stage='production') {
  const registry=createLocalRegistry(),production=stage==='production';
  const config=buildBackendConfig(stage,registry);
  const {worker,databaseId,clerkIssuer:issuer}=registry[stage];
  const origin=production?'https://yindongliang.com':'https://preview.example.invalid';
  const target={stage,worker,databaseId,issuer,origin,aiSearchUrl:'https://fixture.search.ai.cloudflare.com/search'};
  const sql=new DatabaseSync(':memory:');
  t.after(()=>sql.close());
  for (const file of ['0001_environment','0002_application']) {
    sql.exec(readFileSync(new URL('../migrations/'+file+'.sql',import.meta.url),'utf8'));
  }
  sql.prepare('INSERT INTO backend_environment VALUES(1,?)').run(stage);
  if (production) sql.prepare("INSERT INTO index_now VALUES('fixture',1.5,?,?,?,'old',1,'snapshot',0,1)")
    .run('yindongliang.com','f'.repeat(32),JSON.stringify([['/', 'e'.repeat(64)]]));
  const vars={...config.vars,SITE_ORIGIN:origin,AI_SEARCH_PUBLIC_URL:'https://fixture.search.ai.cloudflare.com',
    ...(production?{SIDE_EFFECTS_ENABLED:'true',INDEXNOW_TARGET:'cloudflare',CHAT_TARGET:'cloudflare',EMAIL_TARGET:'cloudflare',
      BACKEND_READS_ENABLED:'true',BACKEND_WRITES_ENABLED:'true'}:{})};
  const objects=config.durable_objects.bindings.map(({class_name},i)=>({
    id:'namespace-'+i,class:class_name,script:worker,use_sqlite:true,
  }));
  const bindings=[
    ...Object.entries(vars).map(([name,text])=>({name,text,type:'plain_text'})),
    {name:'CLERK_JWT_KEY',type:'secret_text'},
    ...(production?[{name:'INDEXNOW_RELEASE_SECRET',type:'secret_text'},{name:'EMAIL_TOKEN_KEY',type:'secret_text'}]:[]),
    {name:'DB',type:'d1',database_id:databaseId},
    {name:'TASKS',type:'queue',queue_name:worker+'-tasks'},
    ...config.durable_objects.bindings.map((obj,i)=>({...obj,type:'durable_object_namespace',namespace_id:objects[i].id})),
    ...config.r2_buckets.map(({binding,bucket_name})=>({name:binding,type:'r2_bucket',bucket_name})),
  ];
  const queue={queue_name:worker+'-tasks',queue_id:'a'.repeat(32),settings:{delivery_paused:false},
    producers:[{type:'worker',script:worker}],consumers:[{type:'worker',script:worker,
      dead_letter_queue:worker+'-dlq',settings:{max_retries:3}}]};
  const dead={queue_name:worker+'-dlq',queue_id:'b'.repeat(32),consumers_total_count:0};
  const db={name:worker+'-db',uuid:databaseId};
  const buckets=Object.fromEntries(['attachments','references'].map(suffix=>[suffix,{
    managed:{enabled:false},custom:{domains:[]},
  }]));
  const calls=[];
  async function request(url,options) {
    const {headers,body,method,redirect,signal}=options;
    assert.ok(url.startsWith(prefix+'/') && signal instanceof AbortSignal);
    assert.equal(redirect,'error');
    assert.equal(headers.authorization,'Bearer '+env.CLOUDFLARE_API_TOKEN);
    const path=url.slice(prefix.length);
    const query=path==='/d1/database/'+databaseId+'/query';
    assert.equal(method,query?'POST':'GET');
    calls.push({path,body});
    const ok=(result,result_info)=>Response.json({success:true,result,result_info,errors:[]});
    if (query) {
      const {sql:statement}=JSON.parse(body);
      assert.match(statement,/^SELECT /);
      assert.doesNotMatch(statement,/;|\b(?:update|insert|delete|drop|create|alter)\b/i);
      return ok([{success:true,results:sql.prepare(statement).all()}]);
    }
    assert.equal(body,undefined);
    if (path==='/workers/scripts/'+worker+'/settings') return ok({bindings});
    if (path==='/d1/database/'+databaseId) return ok(db);
    if (path==='/queues?page=1&name='+worker+'-tasks') return ok([queue]);
    if (path==='/queues?page=1&name='+worker+'-dlq') return ok([dead]);
    for (const [i,item] of objects.entries()) {
      if (path==='/workers/durable_objects/namespaces?per_page=1000&page='+(i+1))
        return ok([item],{page:i+1,total_pages:objects.length});
    }
    for (const suffix of Object.keys(buckets)) for (const domain of ['managed','custom']) {
      if (path==='/r2/buckets/'+worker+'-'+suffix+'/domains/'+domain) return ok(buckets[suffix][domain]);
    }
    throw Error('unexpected call');
  }
  const run=(fn=request)=>assertCloudflareTarget(target,env,fn);
  const binding=name=>bindings.find(item=>item.name===name);
  const reject=async(fn)=>assert.rejects(run(fn),error=>
    /^Cloudflare target preflight failed \([A-Za-z0-9 ]+\)\.$/.test(error.message) && !error.cause);
  return {run,reject,bindings,binding,objects,sql,db,calls,queue,dead,buckets,target,request};
}

for (const stage of ['production','preview']) test(stage+' verifies settings, D1, both SQLite namespaces, bucket privacy and queue wiring',async t=>{
  const {run,calls,binding,objects,sql}=fixture(t,stage);
  const before=sql.prepare('SELECT * FROM index_now').all();
  await run();
  assert.equal(calls.length,11);
  assert.equal(calls.filter(c=>c.body).length,1);
  if (stage==='preview') assert.doesNotMatch(JSON.stringify(calls),/index_now|production|yindongliang\.com/);
  const db=binding('DB');
  db.id=db.database_id;
  delete db.database_id;
  delete binding('CHAT').namespace_id;
  objects.reverse();
  await run();
  assert.deepEqual(sql.prepare('SELECT * FROM index_now').all(),before);
});

test('a cross-stage target or malformed credentials fail before the first account request',async t=>{
  for (const patch of [{stage:'dev'},{worker:'other-preview'},{worker:'../worker-production'},
    {databaseId:'../other'},{origin:'https://other.example.invalid'},{issuer:'https://test.clerk.accounts.dev'}]) {
    const {target,calls,reject}=fixture(t);
    Object.assign(target,patch);
    await reject();
    assert.deepEqual(calls,[]);
  }
  let requests=0;
  for (const patch of [{CLOUDFLARE_ACCOUNT_ID:'bad'},{CLOUDFLARE_API_TOKEN:'a\nb'}]) {
    await assert.rejects(assertCloudflareTarget(fixture(t).target,{...env,...patch},async()=>{requests++;}));
  }
  assert.equal(requests,0);
});

test('missing, extra, ambiguous, foreign, disabled and plaintext bindings cannot pass',async t=>{
  for (const [name,patch] of [['DB',{id:'other'}],['CHAT',{script_name:'other'}],['CHAT',{environment:'dev'}],
    ['REALTIME',{class_name:'ChatSession'}],['TASKS',{queue_name:'foreign'}],['CHAT_REFERENCES',{bucket_name:'other'}],
    ['ATTACHMENTS',{jurisdiction:'eu'}],['CLERK_JWT_KEY',{type:'plain_text',text:'private-fixture'}],
    ['INDEXNOW_RELEASE_SECRET',{type:'plain_text',text:'private-fixture'}],['INDEXNOW_TARGET',{text:'shadow'}],
    ['EMAIL_TOKEN_KEY',{type:'plain_text',text:'private-fixture'}],['EMAIL_TARGET',{text:'shadow'}],
    ['CHAT_TARGET',{text:'isolated-v1'}],
    ['CLERK_FRONTEND_API_URL',{text:'https://other.invalid'}],['SITE_ORIGIN',{text:'https://other.invalid'}],
    ['APP_ENV',{text:'preview'}],['AI_SEARCH_PUBLIC_URL',{text:'https://wrong.search.ai.cloudflare.com'}],
    ...['BACKEND_READS_ENABLED','BACKEND_WRITES_ENABLED','SIDE_EFFECTS_ENABLED'].map(key=>[key,{text:'false'}])]) {
    const {binding,reject,calls}=fixture(t);
    Object.assign(binding(name),patch);
    await reject();
    assert.equal(calls.length,1);
  }
  for (const extra of [{name:'DB',type:'d1'},{name:'ARCHIVES',type:'r2_bucket'},
    {name:'CONVEX_DEPLOY_KEY',type:'secret_text'},
    {name:'BOOKMARK_PILOT',type:'plain_text',text:'isolated-v1'},
    {name:'SOCIAL_PILOT',type:'plain_text',text:'isolated-v1'},
    {name:'ATTACHMENT_PILOT',type:'plain_text',text:'isolated-v1'}]) {
    const {bindings,reject}=fixture(t);
    bindings.push(extra);
    await reject();
  }
  for (const name of ['CLERK_JWT_KEY','CHAT_TARGET','EMAIL_TARGET','EMAIL_TOKEN_KEY']) {
    const {bindings,reject,calls}=fixture(t);
    bindings.splice(bindings.findIndex(b=>b.name===name),1);
    await reject();
    assert.equal(calls.length,1);
  }
});

test('a preview cannot enable live submissions, acquire mail credentials or read a foreign database',async t=>{
  for (const mutate of [
    f=>f.binding('SIDE_EFFECTS_ENABLED').text='true',
    f=>f.binding('CLOUDFLARE_EMAIL_ENABLED').text='true',
    f=>f.bindings.push({name:'INDEXNOW_TARGET',type:'plain_text',text:'cloudflare'}),
    f=>f.bindings.push({name:'INDEXNOW_RELEASE_SECRET',type:'secret_text'}),
    f=>f.bindings.push({name:'CLOUDFLARE_EMAIL_API_TOKEN',type:'secret_text'}),
    f=>f.db.name='other-production-db',
    f=>f.db.uuid='other',
  ]) {
    const f=fixture(t,'preview');
    mutate(f);
    await f.reject();
    assert.ok(f.calls.every(c=>!c.body));
  }
});

test('production requires a single imported checkpoint with a valid proof and expired lease',async t=>{
  for (const statement of ["UPDATE index_now SET expires=9007199254740991","UPDATE index_now SET key='invalid'",
    "UPDATE index_now SET snapshot='[]'","UPDATE index_now SET host='other.invalid'",'DELETE FROM index_now',
    "INSERT INTO index_now SELECT 'other',creation_time,'other.invalid',key,snapshot,lease,expires,status,count,updated_at FROM index_now"]) {
    const {sql,reject}=fixture(t);
    sql.exec(statement);
    await reject();
  }
  const {sql,reject}=fixture(t,'preview');
  sql.exec('DROP TRIGGER environment_no_update; UPDATE backend_environment SET stage=\'production\'');
  await reject();
});

test('both local SQLite classes resolve without namespace IDs and ignore preview and dispatch namespaces',async t=>{
  for (const stage of ['preview','production']) {
    const {objects,binding,run,reject}=fixture(t,stage);
    delete binding('CHAT').namespace_id;
    delete binding('REALTIME').namespace_id;
    const [first,second]=objects;
    objects.unshift({...first,id:'preview-class',preview:{id:'foreign'}},
      {...second,id:'dispatch-class',dispatch_namespace:'foreign'});
    await run();
    first.use_sqlite=false;
    await reject();
    first.use_sqlite=true;
    second.id=first.id;
    await reject();
    second.id='unique';
    for (const item of [first,second]) {
      for (const key of ['preview','dispatch_namespace']) {
        item[key]='foreign';
        await reject();
        delete item[key];
      }
    }
  }
});

test('GET queue owners may use script, service or script_name, and every provided name must agree',async t=>{
  for (const field of ['producers','consumers']) {
    const {queue,target,run,reject}=fixture(t);
    const owner=queue[field][0];
    delete owner.script;
    await reject();
    for (const name of ['script','service','script_name']) {
      owner[name]=target.worker;
      await run();
      owner[name]='foreign';
      await reject();
      delete owner[name];
    }
    Object.assign(owner,{script:target.worker,service:target.worker,script_name:target.worker,
      queue_name:queue.queue_name,environment:'production'});
    await run();
    for (const name of ['script','service','script_name','queue_name','environment','type']) {
      const previous=owner[name];
      owner[name]='foreign';
      await reject();
      owner[name]=previous;
    }
  }
});

test('private buckets, both local namespaces and queue ownership are independently verified',async t=>{
  for (const mutate of [
    f=>f.objects[1].script='foreign', f=>f.objects[0].use_sqlite=false, f=>f.objects[0].id='swapped',
    f=>f.buckets.references.custom.domains.push({enabled:true}), f=>f.buckets.attachments.managed.enabled=true,
    f=>delete f.buckets.references.managed.enabled, f=>f.queue.settings.delivery_paused=true,
    f=>f.queue.settings.delivery_paused='true', f=>f.queue.producers.push(f.queue.producers[0]),
    f=>f.queue.consumers.length=0, f=>f.queue.producers_total_count=2, f=>f.queue.queue_id=f.dead.queue_id,
    f=>f.queue.queue_name='foreign', f=>delete f.queue.consumers[0].settings,
    f=>f.queue.consumers[0].dead_letter_queue='other', f=>f.queue.consumers[0].settings.max_retries=0,
    f=>f.queue.consumers_total_count=2, f=>f.dead.consumers_total_count=1, f=>f.dead.queue_name='foreign',
  ]) {
    const f=fixture(t);
    mutate(f);
    await f.reject();
  }
});

test('errors and redirects cannot disclose secrets, raw API responses or configuration values',async t=>{
  const {reject}=fixture(t);
  for (const bad of [
    ()=>{throw Error('private-fixture');},()=>new Response('private-fixture'),
    ()=>Response.json({success:false,errors:[{message:'private-fixture'}]}),
    ()=>Response.redirect('https://other.invalid'),()=>new Response(null,{status:403}),
  ]) await reject(bad);
});

function unifiedFixture(t,stage='production',overrides={}) {
  const f=fixture(t,stage);
  const production=stage==='production';
  const scriptTag='1'.repeat(32);
  if (production) {
    f.bindings.push(
      {name:'CLERK_JWT_AUDIENCE',type:'plain_text',text:'blog-api-production'},
      {name:'CLERK_PRO_PLAN_SLUG',type:'plain_text',text:'pro_user'},
      {name:'CLOUDFLARE_API_TOKEN',type:'secret_text'},
      {name:'CONSULTATION_ADMIN_TOKEN_IDENTIFIER',type:'secret_text'},
    );
  }
  const state={
    compatibilityDate:'2026-09-07',
    compatibilityFlags:['nodejs_compat','global_fetch_strictly_public'],
    observability:{redact_query_string:true,logs:{invocation_logs:false},traces:{enabled:false}},
    schedules:[{cron:'*/5 * * * *'}],
    domains:[{hostname:'yindongliang.com',enabled:true,service:overrides.domainOwner??'tcitry-blog'}],
    scriptTag,
  };
  Object.assign(f.target,{
    topology:'unified',
    ...(production?{routeMode:overrides.routeMode??'candidate',allowDomainTakeover:overrides.allowDomainTakeover??false}:{}),
    ...(overrides.expectedScriptTag!==undefined?{expectedScriptTag:overrides.expectedScriptTag}:{}),
  });
  const base=f.request;
  const request=async(url,options)=>{
    const path=url.slice(prefix.length);
    const ok=result=>Response.json({success:true,result,errors:[]});
    if (path==='/workers/scripts') return ok([{id:f.target.worker,tag:state.scriptTag}]);
    if (path==='/workers/scripts/'+f.target.worker+'/settings') {
      return ok({
        bindings:f.bindings,
        compatibility_date:state.compatibilityDate,
        compatibility_flags:state.compatibilityFlags,
        observability:state.observability,
      });
    }
    if (path==='/workers/scripts/'+f.target.worker+'/schedules') return ok({schedules:state.schedules});
    if (path==='/workers/domains/records') return ok(state.domains);
    return base(url,options);
  };
  const run=(fn=request)=>assertCloudflareTarget(f.target,env,fn);
  const reject=async(fn)=>assert.rejects(run(fn),error=>
    /^Cloudflare target preflight failed \([A-Za-z0-9 ]+\)\.$/.test(error.message) && !error.cause);
  return {...f,state,request,run,reject};
}

test('unified production and preview targets verify runtime privacy, secrets, cron, domain owner and script tag',async t=>{
  const candidate=unifiedFixture(t,'production',{routeMode:'candidate',expectedScriptTag:'1'.repeat(32)});
  const res=await candidate.run();
  assert.equal(res.compatibilityDate,'2026-09-07');
  assert.equal(res.customDomainOwner,'tcitry-blog');
  assert.equal(res.plainVars.CLERK_JWT_AUDIENCE,'blog-api-production');
  assert.ok(res.secretNames.includes('CONSULTATION_ADMIN_TOKEN_IDENTIFIER'));
  assert.ok(!Object.hasOwn(res.plainVars,'CLERK_JWT_KEY'));
  assert.ok(!Object.hasOwn(res.plainVars,'CLOUDFLARE_API_TOKEN'));

  // Candidate deploy must reject if domain already belongs to backend (avoid accidental detach).
  candidate.state.domains[0].service=candidate.target.worker;
  await candidate.reject();

  // Custom-domain mode requires allowDomainTakeover while still on tcitry-blog.
  const preTakeover=unifiedFixture(t,'production',{routeMode:'custom-domain',allowDomainTakeover:false});
  await preTakeover.reject();
  preTakeover.target.allowDomainTakeover=true;
  assert.equal((await preTakeover.run()).customDomainOwner,'tcitry-blog');

  // Once cut over, custom-domain mode passes without allowDomainTakeover.
  const postTakeover=unifiedFixture(t,'production',{routeMode:'custom-domain',domainOwner:'blog-backend-local-production'});
  postTakeover.state.domains[0].service=postTakeover.target.worker;
  assert.equal((await postTakeover.run()).customDomainOwner,postTakeover.target.worker);

  const preview=unifiedFixture(t,'preview');
  const pRes=await preview.run();
  assert.equal(pRes.plainVars.APP_ENV,'preview');
  assert.equal(pRes.customDomainOwner,undefined);
});

test('unified target rejects self-bindings, missing secrets, bad privacy flags, cron/tag drift and builds drift',async t=>{
  for (const mutate of [
    f=>f.bindings.push({name:'BACKEND',type:'service',service:f.target.worker}),
    f=>f.bindings.push({name:'ANY_SERVICE',type:'service',service:'other'}),
    f=>f.bindings.splice(f.bindings.findIndex(b=>b.name==='CONSULTATION_ADMIN_TOKEN_IDENTIFIER'),1),
    f=>f.bindings.splice(f.bindings.findIndex(b=>b.name==='CLOUDFLARE_API_TOKEN'),1),
    f=>f.state.compatibilityDate='2025-01-01',
    f=>f.state.compatibilityFlags=['nodejs_compat'],
    f=>f.state.observability.logs.invocation_logs=true,
    f=>f.state.observability.traces.enabled=true,
    f=>f.state.observability.redact_query_string=false,
    f=>f.state.schedules=[{cron:'*/15 * * * *'}],
    f=>f.state.scriptTag='2'.repeat(32),
  ]) {
    const f=unifiedFixture(t,'production',{expectedScriptTag:'1'.repeat(32)});
    mutate(f);
    await f.reject();
  }
  const goodTrigger={branch_includes:['main'],build_command:'npm run build:workers',deploy_command:'npm run deploy:verified',repo_connection:{repo_name:'tcitry.github.io'}};
  assert.equal(assertBuildsTriggerAlignment([goodTrigger],{
    branch:'main',buildCommand:'npm run build:workers',deployCommand:'npm run deploy:verified',repository:'tcitry.github.io',
    deployHookCount:1,minDeployHooks:1,
  }),true);
  for (const bad of [
    [],
    [goodTrigger,goodTrigger],
    [{...goodTrigger,branch_includes:['dev']}],
    [{...goodTrigger,deploy_command:'npx wrangler deploy'}],
    [{...goodTrigger,repo_connection:{repo_name:'other'}}],
  ]) {
    assert.throws(()=>assertBuildsTriggerAlignment(bad,{
      branch:'main',buildCommand:'npm run build:workers',deployCommand:'npm run deploy:verified',repository:'tcitry.github.io',
    }));
  }
  assert.throws(()=>assertBuildsTriggerAlignment([goodTrigger],{
    branch:'main',buildCommand:'npm run build:workers',deployCommand:'npm run deploy:verified',deployHookCount:0,minDeployHooks:1,
  }));
});
