// Actual workerd and local D1, with an in-memory queue and a build-time
// replacement for every outbound fetch. No deployed resources or user data.
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

async function exercise(DB, {emailRequest,commentRequest,dispatchEmail,consumeEmail,freezeEmail,mergeUnsubscribes}) {
  const check = (ok,code) => { if (!ok) throw Error(code); };
  const issuer = 'https://issuer.invalid';
  const address = 'reader@example.invalid';
  const queue = [];
  const env = {
    DB, APP_ENV:'production', EMAIL_TARGET:'cloudflare', SITE_ORIGIN:'https://yindongliang.com',
    BACKEND_READS_ENABLED:'true', BACKEND_WRITES_ENABLED:'true', SIDE_EFFECTS_ENABLED:'true',
    CLOUDFLARE_EMAIL_ENABLED:'true', CLERK_FRONTEND_API_URL:issuer, EMAIL_TOKEN_KEY:'a'.repeat(64),
    CLOUDFLARE_EMAIL_ACCOUNT_ID:'b'.repeat(32), CLOUDFLARE_EMAIL_FROM:'sender@example.invalid',
    CLOUDFLARE_EMAIL_API_TOKEN:'test-fixture-only', TASKS:{send:async message=>queue.push(message)},
  };
  let submissions=0, requests=0;
  globalThis.mockEmailFetch = async (url,opts) => {
    requests++;
    if (url===env.SITE_ORIGIN+'/search/references.json') return Response.json({documents:[]});
    submissions++;
    const message=JSON.parse(opts.body);
    check(url.endsWith('/email/sending/send') && message.to===address, 'unexpected delivery');
    check(message.headers['List-Unsubscribe'].startsWith('<'+env.SITE_ORIGIN+'/email/unsubscribe?'),
      'incorrect unsubscribe destination');
    return Response.json({success:true,errors:[],result:{queued:[address],message_id:'test-only'}});
  };
  const run = (sql,...args) => DB.prepare(sql).bind(...args).run();
  const count = (table) => DB.prepare('SELECT count(*) AS n FROM '+table).first('n');
  const state = body => DB.prepare('SELECT status FROM outbox WHERE id=?').bind(body.id).first('status');
  const receive = async (configured,body) => {
    const disposition=[];
    const ack=()=>disposition.push('ack');
    const retry=()=>disposition.push('retry');
    await consumeEmail(configured,{queue:'local-inbox',messages:[{body,ack,retry}],ackAll:ack,retryAll:retry});
    return disposition.join(',');
  };
  const account = async name => {
    const owner=issuer+'|'+name;
    await run("INSERT INTO identity_map VALUES(?,?,?,'enrolment',1)",issuer,name,owner);
    return {owner,email:name+'@example.invalid',username:name,expiresAt:Date.now()+120000,ready:false,isAdmin:false};
  };

  // This simulated production stage exists only in the throwaway local DB.
  await run("INSERT INTO backend_environment VALUES(1,'production')");
  const batch=await freezeEmail(env);
  check(batch===1 && await freezeEmail(env)===batch,'freeze fresh generation');
  check((await mergeUnsubscribes(env,batch,'target')).done,'empty inbox');
  const reader=await account('reader');
  await emailRequest(env,reader,'updateMine',{enabled:true,commentReply:true});
  const send = (who, extra={}) => commentRequest(env,who,'comments.add',{
    requestId:crypto.randomUUID(),pathname:'/docs/example/',body:'fixture',...extra,
  });
  const parentId=await send(reader);
  const reply = async name => {
    const writer=await account(name);
    const requestId=crypto.randomUUID();
    const id=await send(writer,{parentId,requestId});
    check(await send(writer,{parentId,requestId})===id,'comment replay');
    const size=queue.length;
    await dispatchEmail(env);
    check(queue.length===size+1,'missing or duplicate job');
    const body=queue.at(-1);
    check(Object.keys(body).sort().join(',')==='generation,id','queue privacy');
    return body;
  };

  const first=await reply('one');
  for (const override of [{APP_ENV:'dev'},{APP_ENV:'preview'},{EMAIL_TARGET:''}]) {
    check(await receive({...env,...override},first)==='retry','wrong environment');
    check(await state(first)==='queued' && !requests,'wrong environment claimed a job');
  }
  const next=await freezeEmail(env);
  check(await receive(env,first)==='retry' && await state(first)==='queued' && !requests,'not frozen');
  await emailRequest(env,reader,'updateMine',{newsletter:false});
  check(next===2 && (await mergeUnsubscribes(env,next,'target')).watermark===1,'frozen unsubscribe');
  check(await receive(env,first)==='ack' && await state(first)==='accepted','not acknowledged');
  check(await receive(env,first)==='ack' && submissions===1,'duplicate submission');
  check(await DB.prepare('SELECT status FROM email_send_log').first('status')==='queued','queued result lost');
  check(await count('email_thread_throttle')===1,'missing throttle');

  const second=await reply('two');
  const off={...env,CLOUDFLARE_EMAIL_ENABLED:'false'};
  check(await receive(off,second)==='ack' && await state(second)==='skipped','paused queue');
  check(await receive(env,second)==='ack' && submissions===1,'paused job replayed');
  await commentRequest(off,await account('three'),'comments.add',{
    requestId:crypto.randomUUID(),pathname:'/docs/example/',body:'paused',parentId,
  });
  check(await count('outbox')===2,'paused delivery created backlog');

  await run("UPDATE email_thread_throttle SET last_sent_at=last_sent_at-600000");
  const third=await reply('four');
  await emailRequest(env,reader,'updateMine',{commentReply:false});
  await emailRequest(env,reader,'updateMine',{commentReply:true});
  check(await receive(env,third)==='ack' && await state(third)==='skipped','stale job');
  await run("WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<105) "+
    "INSERT INTO outbox(id,event_key,kind,resource_id,revision,not_before,created_at,updated_at,next_at) "+
    "SELECT 'off-'||n,'event-'||n,'comment-reply','reply-'||n,'reply-v1:1',0,1,1,1 FROM ids");
  await run("INSERT INTO outbox(id,event_key,kind,resource_id,revision,not_before,created_at,updated_at,next_at) "+
    "VALUES('different','different','reader.changed','reader','1',0,1,1,1)");
  await dispatchEmail(off);
  await dispatchEmail(env);
  check(await DB.prepare("SELECT count(*) AS n FROM outbox WHERE status='ready'").first('n')===1 &&
    await state({id:'different'})==='ready' && queue.length===3,'pause missed or affected unrelated work');
  return {submissions,requests,notifications:await count('notifications'),jobs:await count('outbox')};
}

const root = fileURLToPath(new URL('../../',import.meta.url));
const dir = await mkdtemp(join(tmpdir(),'mail-local-'));
Object.assign(process.env,{
  WRANGLER_SEND_METRICS:'false', CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV:'false', CI:'1',
  WRANGLER_LOG_PATH:join(dir,'local.log'),
});
let harness;
try {
  const {createTestHarness} = await import('wrangler');
  const name='local-delivery-worker';
  const configPath=join(dir,'wrangler.json');
  const contents=`
    import {emailRequest,freezeEmail,mergeUnsubscribes} from './worker/lib/email-preferences';
    import {commentRequest} from './worker/lib/comments';
    import {dispatchEmail,consumeEmail} from './worker/lib/email-queue';
    export default {async fetch(request,{DB}) {
      const run=${exercise.toString()};
      return Response.json(await run(DB,{emailRequest,commentRequest,dispatchEmail,consumeEmail,freezeEmail,mergeUnsubscribes}));
    }};
  `;
  await build({
    stdin:{contents,resolveDir:root}, define:{fetch:'globalThis.mockEmailFetch'},
    format:'esm',bundle:true,platform:'browser',outfile:join(dir,'local.mjs'),
  });
  await writeFile(configPath,JSON.stringify({
    name,main:'local.mjs',compatibility_date:'2026-09-07',workers_dev:false,preview_urls:false,
    send_metrics:false,account_id:'local-dry-run-only',
    d1_databases:[{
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
  assert.deepEqual(await response.json(),{submissions:1,requests:2,notifications:4,jobs:109});
  console.log('Local D1 reply email delivery, replay, freeze, pause and opt-out checks passed. Provider mocked.');
} finally {
  await harness?.close();
  await rm(dir,{recursive:true,force:true});
}
