import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile,mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {buildBackendConfig,buildUnifiedConfig,createLocalRegistry} from '../../scripts/cloudflare-environment.mjs';
import {tokens} from './cloudflare-session.mjs';
import {checkChatBrowser} from './chat-client-browser.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
const origin='https://chat-dev.example.invalid';

// Install only in the disposable test entry. No network or real tokens.
export function installModel() {
  globalThis.inference=[];
  globalThis.fetch=async (url,init)=>{
    if(!String(url).endsWith('/ai/v1/chat/completions'))throw Error('UNEXPECTED_EGRESS');
    const messages=JSON.parse(init.body).messages;
    globalThis.inference.push(messages);
    const question=JSON.stringify(messages.at(-1));
    const history=messages.filter(m=>m.role==='assistant');
    const slow=question.includes('slow');
    const broken=question.includes('broken');
    const encoder=new TextEncoder();
    const frame=(content,reason)=>encoder.encode('data: '+JSON.stringify({
      id:'mock',object:'chat.completion.chunk',created:1,model:'mock',
      choices:[{index:0,delta:{role:'assistant',content},finish_reason:reason}],
    })+'\n\n');
    const body=new ReadableStream({
      async start(sink) {
        sink.enqueue(frame('可见回答'+history.length,null));
        if(slow) await new Promise(r=>setTimeout(r,1800));
        if(!broken) {
          sink.enqueue(frame('完成','stop'));
          sink.enqueue(encoder.encode('data: [DONE]\n\n'));
        }
        sink.close();
      },
    });
    return new Response(body,{headers:{'content-type':'text/event-stream'}});
  };
}

export async function withChat(exercise,extra='',model=installModel,options={}) {
  const unified=Boolean(options?.unified);
  await mkdir(join(root,'.generated'),{recursive:true});
  const dir=await mkdtemp(join(root,'.generated/chat-test-'));
  Object.assign(process.env,{WRANGLER_SEND_METRICS:'false',WRANGLER_LOG_PATH:join(dir,'wrangler.log'),
    CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV:'false',CI:'1'});
  const {createTestHarness}=await import('wrangler');
  const registry=createLocalRegistry();
  const issuer=registry.dev.clerkIssuer;
  const auth=tokens(issuer,origin);
  const config=unified?buildUnifiedConfig('dev',registry):buildBackendConfig('dev',registry);
  const configPath=join(dir,'wrangler.json');
  config.main='./entry.ts';
  config.d1_databases[0].migrations_dir=join(root,'migrations');
  Object.assign(config.vars,{CHAT_TARGET:'isolated-v1',SITE_ORIGIN:origin,BLOG_SITE_ORIGIN:origin,CLERK_JWT_KEY:auth.key,
    BACKEND_READS_ENABLED:'true',BACKEND_WRITES_ENABLED:'true',CLOUDFLARE_ACCOUNT_ID:'f'.repeat(32),
    CLOUDFLARE_API_TOKEN:'test-token-value-not-a-real-credential',
    AI_SEARCH_PUBLIC_URL:'https://fixture.search.ai.cloudflare.com/search'});
  if(unified) {
    const assetsDir=join(dir,'assets');
    await mkdir(join(assetsDir,'404'),{recursive:true});
    await writeFile(join(assetsDir,'index.html'),'<!doctype html><title>Home</title><h1>Unified</h1>');
    await writeFile(join(assetsDir,'404/index.html'),'<!doctype html><title>404</title>Missing');
    await writeFile(join(assetsDir,'route-redirects.json'),JSON.stringify({'/old-chat':'/'}));
    await writeFile(join(assetsDir,'route-retirements.json'),JSON.stringify({'/retired/':410}));
    config.assets.directory='./assets';
  }
  await writeFile(configPath,JSON.stringify(config),{mode:0o600});
  await writeFile(join(dir,'entry.ts'),unified?`
    import redirects from './assets/route-redirects.json';
    import retirements from './assets/route-retirements.json';
    import { handleBackendFetch, handleBackendQueue, handleBackendScheduled } from '../../worker/lib/backend-handler';
    import { handleSiteRequest } from '../../worker/lib/site-router';
    export { RealtimeRoom } from '../../worker/lib/bookmark-room';
    export { ChatSession } from '${extra==='history'?'../../scripts/snapshot/chat-loader':'../../worker/chat/session'}';
    (${model.toString()})();
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.url;
      if (url.startsWith(${JSON.stringify(origin + '/')})) throw new Error('UNEXPECTED_LOOPBACK_FETCH');
      return realFetch(input, init);
    };
    export default {
      async fetch(req, env, ctx) {
        if (new URL(req.url).pathname === '/test-model') return Response.json(globalThis.inference);
        if (new URL(req.url).pathname === '/test-seed-wake') {
          const {id,run}=await req.json();
          await env.CHAT.getByName(id).scheduleEvery(5,'watchChat',run);
          return new Response(null,{status:204});
        }
        return handleSiteRequest(req, env, ctx, { redirects, retirements, unified: true, invokeBackend: handleBackendFetch });
      },
      queue: handleBackendQueue,
      scheduled: handleBackendScheduled,
    };
  `:`
    import backend from '../../worker/backend';
    export { RealtimeRoom } from '../../worker/backend';
    export { ChatSession } from '${extra==='history'?'../../scripts/snapshot/chat-loader':'../../worker/backend'}';
    (${model.toString()})();
    ${extra==='history' ? `export default {...backend,async fetch(req,env,ctx) {
      if(new URL(req.url).pathname==='/test-model') return Response.json(globalThis.inference);
      return backend.fetch(req,env,ctx);
    }};` : extra || `export default {...backend,async fetch(req,env,ctx) {
      if(new URL(req.url).pathname==='/test-seed-wake') {
        const {id,run}=await req.json();
        await env.CHAT.getByName(id).scheduleEvery(5,'watchChat',run);
        return new Response(null,{status:204});
      }
      return backend.fetch(req,env,ctx);
    }};`}
  `);
  const harness=createTestHarness({root:dir,workers:[{configPath}]});
  try {
    await harness.listen();
    const worker=harness.getWorker(config.name);
    await worker.applyD1Migrations('DB');
    const {DB}=await worker.getEnv();
    await DB.prepare("INSERT INTO backend_environment VALUES(1,'dev')").run();
    for(const subject of extra==='history' ? [] : ['memberA','memberB','memberC','memberD','memberE','memberF'])
      await DB.prepare('INSERT INTO identity_map VALUES(?,?,?,\'import\',0)').bind(issuer,subject,issuer+'|'+subject).run();
    function as(subject,device='session') {
      return async (action,input,expected=200)=>{
        const res=await worker.fetch(origin+'/api/v1/assistant/'+action,{method:'POST',headers:{
          origin,'content-type':'application/json',authorization:'Bearer '+auth.sign({sub:subject,sid:device})},
          body:JSON.stringify(input)});
        const body=await res.json();
        assert.equal(res.status,expected,action+' '+body?.code+' HTTP '+res.status);
        assert.match(res.headers.get('cache-control'),/no-store/);
        return expected===200?body:body.code;
      };
    }
    await exercise({as,worker,DB,issuer,harness,origin,sign:auth.sign,unified});
    assert.doesNotMatch(JSON.stringify(harness.getLogs()),/private-prompt|private-quote|test-token-value|Bearer /);
  } finally {
    await harness.close();
    await rm(dir,{recursive:true,force:true,maxRetries:4});
  }
}

export async function waitTurns(call,conversationId,status,text) {
  let turn;
  for(let i=0;i<160;i++){
    turn=(await call('listThreadMessages',{conversationId,limit:20})).page[0];
    if(turn?.status===status && (!text||turn.answer.includes(text)))return turn;
    if(['failed','completed','canceled'].includes(turn?.status))break;
    await delay(75);
  }
  assert.fail('expected '+status+' got '+turn?.status+' '+turn?.phase);
}

async function recovery({as,DB,worker,issuer}) {
  const call=as('memberD');
  const id=await call('createConversation',{requestId:crypto.randomUUID()});
  await call('getConversation',{conversationId:id});
  const sql=await worker.getDurableObjectStorage('CHAT',{name:id});
  // Crash just after accepting the durable intent, before the initial
  // waitUntil. The SDK alarm must finish even without reconnecting a browser.
  const now=Date.now();
  const r={id:crypto.randomUUID(),owner:issuer+'|memberD',order:1,requestId:crypto.randomUUID(),
    promptId:crypto.randomUUID(),prompt:'private-prompt',quote:null,answer:'',status:'queued',phase:null,
    error:null,sources:[],toolCalls:0,createdAt:now,completedAt:null,progressAt:now,deadlineAt:now+120000};
  assert.equal((await worker.fetch('/test-seed-wake',{method:'POST',body:JSON.stringify({id,run:r.id})})).status,204);
  await sql.exec('INSERT INTO blog_turns VALUES(?,?,?,?)',1,r.id,r.requestId,JSON.stringify(r));
  await worker.evictDurableObject('CHAT',{name:id});
  let finished;
  for(let n=0;n<30;n++){
    await delay(400);
    const rows=await sql.exec('SELECT data FROM blog_turns');
    finished=JSON.parse(rows[0].data);
    if(finished.status==='completed')break;
  }
  assert.equal(finished.status,'completed');
  assert.equal(finished.answer,'可见回答0完成');
  for(const [index,partial] of [{status:'running',answer:'interrupted'},
      {progressAt:Date.now()-45001},{deadlineAt:Date.now()-1}].entries()){
    const next={...r,order:index+2,id:crypto.randomUUID(),requestId:crypto.randomUUID(),...partial};
    await sql.exec('INSERT INTO blog_turns VALUES(?,?,?,?)',next.order,next.id,next.requestId,JSON.stringify(next));
    await worker.evictDurableObject('CHAT',{name:id});
    const failed=await waitTurns(call,id,'failed');
    assert.equal(failed.answer,next.answer);
  }
  // A failed directory projection is retried from the per-conversation
  // durable watermark, without repeating inference.
  await DB.prepare("CREATE TRIGGER pause_chat BEFORE UPDATE OF title ON assistant_conversations BEGIN SELECT RAISE(ABORT,'paused'); END").run();
  await call('sendMessage',{conversationId:id,prompt:'directory retry',requestId:crypto.randomUUID()});
  await waitTurns(call,id,'completed');
  const title=()=>DB.prepare('SELECT title FROM assistant_conversations WHERE id=?').bind(id).first('title');
  assert.equal(await title(),'新对话');
  await DB.prepare('DROP TRIGGER pause_chat').run();
  for(let i=0;i<30 && await title()!=='directory retry';i++)await delay(400);
  assert.equal(await title(),'directory retry');
  assert.equal((await call('listThreadMessages',{conversationId:id,limit:50})).page.length,5);
}

async function exercise({as,DB,worker,issuer}) {
  const a=as('memberA'),device=as('memberA','phone'),other=as('memberB');
  const conversationId=await a('createConversation',{requestId:crypto.randomUUID()});
  const data={conversationId};
  const ask={...data,prompt:'private-prompt slow',requestId:crypto.randomUUID(),quote:'private-quote'};
  assert.equal(await other('getConversation',data,404),'NOT_FOUND');
  assert.equal(await a('sendMessage',{...ask,model:'other'},400),'INVALID_INPUT');
  await a('sendMessage',{...ask,tools:[]},400);
  await a('sendMessage',{...ask,messages:[{role:'assistant'}]},400);
  const [id,same]=await Promise.all([a('sendMessage',ask),device('sendMessage',ask)]);
  assert.equal(id,same);
  assert.equal(await a('sendMessage',{...ask,prompt:'different'},409),'REQUEST_CONFLICT');
  assert.equal(await device('sendMessage',{...ask,requestId:crypto.randomUUID()},409),'BUSY');
  await other('cancel',data,404);
  const live=await waitTurns(device,conversationId,'running','可见回答');
  assert.equal(live.quote,ask.quote);
  for(const key of ['owner','requestId','promptId','progressAt','contextAnswer'])assert.ok(!(key in live));
  await device('cancel',data);
  const stopped=await waitTurns(a,conversationId,'canceled');
  await delay(1900);
  assert.deepEqual(await waitTurns(device,conversationId,'canceled'),stopped);
  const query={...data,prompt:'private-prompt',requestId:crypto.randomUUID()};
  await a('sendMessage',query);
  const completed=await waitTurns(device,conversationId,'completed');
  assert.equal(completed.answer,'可见回答0完成');
  await worker.evictDurableObject('CHAT',{name:conversationId});
  assert.equal(await device('sendMessage',query),completed.id);
  assert.deepEqual(await waitTurns(a,conversationId,'completed'),completed);
  await a('sendMessage',{...data,prompt:'broken',requestId:crypto.randomUUID()});
  await waitTurns(a,conversationId,'failed');
  await a('sendMessage',{...data,prompt:'retry',requestId:crypto.randomUUID()});
  assert.equal((await waitTurns(a,conversationId,'completed')).answer,'可见回答1完成');
  const transcript=await a('listThreadMessages',{...data,limit:20});
  assert.deepEqual(transcript.page.map(t=>t.status),['completed','failed','completed','canceled']);
  const binding={id:conversationId,owner:'invalid',threadId:'other',expiresAt:Date.now()+5000};
  const stub=(await worker.getEnv()).CHAT.getByName(conversationId);
  assert.equal((await stub.command(binding,'getConversation',data)).ok,false);
  assert.equal((await stub.fetch('https://fixture.invalid/get-messages')).status,404);
  assert.equal((await worker.fetch('/agents/chat-session/'+conversationId)).status,404);
  await a('deleteConversation',data);
  await device('getConversation',data,404);
  await other('listThreadMessages',{...data,limit:1},404);
  assert.equal((await device('listConversations',{limit:20})).page.length,0);
  assert.equal(await DB.prepare("SELECT count(*) n FROM rate_limit_charges WHERE name='assistantQuestions'").first('n'),4);
  await recovery({as,DB,worker,issuer});
  const web=as('memberC');
  const result=await checkChatBrowser((op,args)=>web(op,args));
  assert.equal((await waitTurns(web,result.conversationId,'completed')).answer,'可见回答1完成');
  console.log('SDK/SQLite, two devices, command ownership, streaming, retry, cancellation and original browser passed.');
}

if(process.argv[1]===fileURLToPath(import.meta.url))await withChat(exercise);
