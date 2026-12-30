import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const bundle = await build({
  stdin:{resolveDir:fileURLToPath(new URL('../',import.meta.url)),contents:`
    export { deliverReply } from './worker/lib/email-delivery';
    export { sealEmailToken } from './worker/lib/email-token';
    export { prepareOutbox,dispatchOutbox,consumeOutbox } from './worker/lib/outbox';
  `},
  // The bundle has no path to the network. Every public-index request and
  // provider submission goes to the per-test mock.
  define:{fetch:'globalThis.mockEmailFetch'},
  bundle:true,write:false,platform:'node',format:'esm',
});
const {deliverReply,sealEmailToken,prepareOutbox,dispatchOutbox,consumeOutbox} =
  await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].text).toString('base64'));

const site = 'https://yindongliang.com';
const path = '/docs/Golang/00-overview/';
const issuer = 'https://issuer.invalid';
const recipient = issuer+'|reader';
const writer = issuer+'|writer';
const address = 'reader@example.invalid';
const token = 'old+template/value';
const success = fields => Response.json({success:true,errors:[],result:{message_id:'provider-id',...fields}});
const failure = (status,code) => Response.json({success:false,result:null,errors:[{code,message:'private error'}]},{status});

async function fixture(t, stage='production') {
  const sql = new DatabaseSync(':memory:');
  t.after(() => {sql.close(); delete globalThis.mockEmailFetch;});
  sql.exec('PRAGMA foreign_keys=ON');
  const dir = new URL('../migrations/',import.meta.url);
  for (const file of readdirSync(dir).filter(f => /^000[1-9]_/.test(f)).sort()) {
    sql.exec(readFileSync(new URL(file,dir),'utf8'));
  }
  const DB = {
    withSession(mode) { assert.equal(mode,'first-primary'); return this; },
    prepare(query) {
      const statement = sql.prepare(query);
      return {bind(...args) {
        const execute = () => ({results:statement.all(...args),meta:{changes:sql.prepare('SELECT changes() AS n').get().n}});
        return {execute,first:async () => execute().results[0] ?? null, all:async () => execute(),run:async () => execute()};
      }};
    },
    async batch(batch) {
      sql.exec('BEGIN');
      try {
        const output = batch.map(item => item.execute());
        sql.exec('COMMIT');
        return output;
      } catch (error) {sql.exec('ROLLBACK');throw error;}
    },
  };
  const env = {DB,APP_ENV:'production',EMAIL_TARGET:'cloudflare',BACKEND_WRITES_ENABLED:'true',BACKEND_READS_ENABLED:'true',
    SITE_ORIGIN:site,SIDE_EFFECTS_ENABLED:'true',CLOUDFLARE_EMAIL_ENABLED:'true',CLERK_FRONTEND_API_URL:issuer,
    EMAIL_TOKEN_KEY:'a'.repeat(64),CLOUDFLARE_EMAIL_ACCOUNT_ID:'b'.repeat(32),CLOUDFLARE_EMAIL_API_TOKEN:'test-only',
    CLOUDFLARE_EMAIL_FROM:'sender@example.invalid'};
  const run = (q,...args) => sql.prepare(q).run(...args);
  const one = (q,...args) => sql.prepare(q).get(...args);
  run('INSERT INTO backend_environment VALUES(1,?)',stage);
  run("INSERT INTO email_runtime VALUES(1,'active',1)");
  run("INSERT INTO identity_map VALUES(?,'reader',?,'import',1)",issuer,recipient);
  run(`INSERT INTO email_preferences
    (id,creation_time,owner,enabled,comment_reply,likes,new_comment,newsletter,unsubscribe_token,cached_email,updated_at)
    VALUES('pref',1,?,1,1,0,0,0,?,?,1)`,recipient,await sealEmailToken(env,recipient,token),address);
  const now = Date.now()-50;
  const comment = (id,owner,parent=null) => run(`INSERT INTO comments
    (id,owner,parent_id,creation_time,created_at,pathname,author_name,body,article_title)
    VALUES(?,?,?,?,?,?,?,?,'Untrusted title')`,id,owner,parent,now,now,path,'Alice <x>','**回答** <tag> & [标题](https://example.invalid)');
  comment('root',writer);
  comment('parent',recipient,'root');
  async function add(tag='first',{parent='parent',receipt=true,revision='reply-v1:1',at=now}={}) {
    const id = 'reply-'+tag;
    const resourceId = 'notice-'+tag;
    comment(id,writer,parent);
    if (receipt) run("INSERT INTO operation_receipts VALUES(?,'comments.add',?,?,?,?)",writer,tag,'c'.repeat(64),id,now);
    run("INSERT INTO notifications(id,creation_time,recipient,kind,created_at,comment_id) VALUES(?,?,?,'comment_reply',?,?)",
      resourceId,now,recipient,now,id);
    const key = 'comment-reply:'+resourceId;
    await prepareOutbox(DB,{key,kind:'comment-reply',resourceId,revision},at).run();
    return dispatch();
  }
  const queue = [];
  async function dispatch() {
    await dispatchOutbox(DB,{send:async m=>queue.push(m)},{enabled:true});
    return queue.at(-1);
  }
  const consume = (message=queue.at(-1)) => consumeOutbox(DB,message,job=>deliverReply(env,job),{enabled:true});
  const log = (tag='first') => one('SELECT * FROM email_send_log WHERE notification_id=?','notice-'+tag);
  const throttle = () => one('SELECT * FROM email_thread_throttle WHERE recipient=?',recipient);
  const calls = [];
  const requests = [];
  const mock = {
    submit:() => success({delivered:[address]}),
    index:() => Response.json({documents:[{url:site+'/docs/Linux/Golang/00-overview/',title:'可信标题'}]}),
  };
  globalThis.mockEmailFetch = async (url,opts) => {
    requests.push(url);
    if (url===site+'/search/references.json') return mock.index();
    calls.push({url,opts,mail:JSON.parse(opts.body)});
    return mock.submit();
  };
  const retry = async () => {
    run("UPDATE outbox SET next_at=0 WHERE status='ready'");
    return consume(await dispatch());
  };
  return {env,add,comment,consume,retry,log,throttle,one,run,calls,requests,mock};
}

test('a live reply sends once using trusted article titles, protected links and escaped bodies', async t => {
  const {add,consume,log,calls,requests,throttle}=await fixture(t);
  const job = await add();
  assert.deepEqual(Object.keys(job).sort(),['generation','id']);
  assert.deepEqual((await Promise.all([consume(job),consume(job)])).sort(),['accepted','ignored']);
  assert.equal(calls.length,1);
  const [{mail,opts}]=calls;
  assert.deepEqual(requests,[site+'/search/references.json',
    'https://api.cloudflare.com/client/v4/accounts/'+'b'.repeat(32)+'/email/sending/send']);
  assert.equal(opts.method,'POST');
  assert.equal(opts.redirect,'error');
  assert.equal(mail.to,address);
  assert.equal(mail.subject,'「可信标题」收到新回复');
  assert.match(mail.html,/Alice &lt;x&gt;/);
  // Preserve the old Markdown stripping rule (quote markers are removed).
  assert.match(mail.html,/回答 &lt;tag &amp; 标题/);
  assert.doesNotMatch(mail.html,/<tag>|<x>|Untrusted title/);
  assert.ok(mail.text.includes(site+path+'#comment-reply-first'));
  assert.ok(mail.text.includes(site+'/email/unsubscribe/?token='+encodeURIComponent(token)));
  assert.ok(mail.html.includes('&amp;category=commentReply'));
  assert.deepEqual(mail.headers,{
    'List-Unsubscribe':'<'+site+'/email/unsubscribe?token='+encodeURIComponent(token)+'&category=commentReply>',
    'List-Unsubscribe-Post':'List-Unsubscribe=One-Click',
  });
  assert.equal(log().idempotency_key,'comment-reply:notice-first');
  assert.equal(log().provider_message_id,'provider-id');
  assert.equal(log().status,'sent');
  assert.equal(throttle().thread_key,path+'#root');
  assert.doesNotMatch(JSON.stringify(log()),/old\+template|Alice|issuer-token|test-only|unsubscribe|回答/);
});

test('dev, preview and incomplete settings never contact the provider or title index', async t => {
  for (const [key,value] of Object.entries({
    APP_ENV:'preview',EMAIL_TARGET:'',SITE_ORIGIN:'https://other.invalid',BACKEND_READS_ENABLED:'false',BACKEND_WRITES_ENABLED:'false',
    SIDE_EFFECTS_ENABLED:'false',CLOUDFLARE_EMAIL_ENABLED:'false',CLOUDFLARE_EMAIL_FROM:'x@y.invalid\nother@z.invalid',
    CLOUDFLARE_EMAIL_API_TOKEN:'',CLOUDFLARE_EMAIL_ACCOUNT_ID:'',EMAIL_TOKEN_KEY:'',
  })) {
    const {env,add,consume,requests}=await fixture(t);
    env[key]=value;
    assert.equal(await consume(await add()),'skipped');
    assert.equal(requests.length,0);
  }
  for (const stage of ['dev','preview']) {
    const {add,consume,requests}=await fixture(t,stage);
    assert.equal(await consume(await add()),'skipped');
    assert.equal(requests.length,0);
  }
});

test('the consumer requires a live receipt and an exact notification and preference revision', async t => {
  for (const options of [{receipt:false},{revision:'1'},{revision:'reply-v1:2'},{at:1}]) {
    const {add,consume,requests}=await fixture(t);
    assert.equal(await consume(await add('first',options)),'skipped');
    assert.equal(requests.length,0);
  }
  for (const query of [
    "UPDATE email_runtime SET mode='frozen'",
    "DELETE FROM email_runtime",
    "UPDATE email_preferences SET comment_reply=0",
    "UPDATE email_preferences SET enabled=0",
    "UPDATE email_preferences SET email_disabled_at=0",
    "UPDATE email_preferences SET cached_email=NULL",
    "UPDATE email_preferences SET cached_email='reader@example.invalid,other@example.invalid'",
    "UPDATE email_preferences SET unsubscribe_token='plaintext'",
    "UPDATE comments SET deleted_at=1 WHERE id='parent'",
    "UPDATE comments SET deleted_at=1 WHERE id='reply-first'",
    "UPDATE notifications SET recipient='other'",
    "UPDATE notifications SET kind='new_comment'",
    "DELETE FROM notifications",
  ]) {
    const {add,consume,run,requests}=await fixture(t);
    const job=await add();
    run(query);
    assert.equal(await consume(job),'skipped');
    assert.equal(requests.length,0);
  }
});

test('all imported send log states block replay, including failed and pending', async t => {
  for (const status of ['sent','queued','pending','skipped','failed']) {
    const {run,add,consume,requests,log}=await fixture(t);
    const job=await add();
    run(`INSERT INTO email_send_log(id,creation_time,notification_id,recipient,email,status,reason,created_at)
      VALUES('history',1,'notice-first',?,?,?,'retryable',1)`,recipient,address,status);
    assert.equal(await consume(job),'skipped');
    assert.equal(log().id,'history');
    assert.equal(log().status,status);
    assert.equal(requests.length,0);
  }
});

test('an opt-out, address change, deletion or freeze during the title lookup invalidates the reservation', async t => {
  for (const update of [
    "UPDATE email_preferences SET comment_reply=0",
    "UPDATE email_preferences SET cached_email='other@example.invalid'",
    "UPDATE comments SET deleted_at=3 WHERE id='parent'",
    "UPDATE email_runtime SET mode='frozen'",
  ]) {
    const {mock,add,consume,calls,log,run}=await fixture(t);
    mock.index=()=>{run(update);return Response.json({documents:[]});};
    assert.equal(await consume(await add()),'skipped');
    assert.equal(calls.length,0);
    assert.equal(log().reason,'target_changed');
  }
});

test('queued differs from delivery and blocks the same thread for ten minutes, including nested replies', async t => {
  const {mock,add,comment,consume,calls,log,run,throttle}=await fixture(t);
  mock.submit=()=>success({queued:[address]});
  assert.equal(await consume(await add()),'accepted');
  assert.equal(log().status,'queued');
  comment('deep',recipient,'reply-first');
  assert.equal(await consume(await add('second',{parent:'deep'})),'skipped');
  assert.equal(log('second').reason,'throttled');
  assert.equal(calls.length,1);
  run('UPDATE email_thread_throttle SET last_sent_at=last_sent_at-600000');
  assert.equal(await consume(await add('third',{parent:'deep'})),'accepted');
  assert.equal(calls.length,2);
  assert.equal(throttle().thread_key,path+'#root');
});

test('two concurrent jobs reserve only one submission in a thread, without blocking other threads', async t => {
  const {mock,add,comment,consume,calls}=await fixture(t);
  const started=Promise.withResolvers();
  const release=Promise.withResolvers();
  mock.submit=async()=>{started.resolve();await release.promise;return success({delivered:[address]});};
  const first=consume(await add());
  await started.promise;
  assert.equal(await consume(await add('second')),'skipped');
  comment('other',recipient);
  mock.submit=()=>success({delivered:[address]});
  assert.equal(await consume(await add('third',{parent:'other'})),'accepted');
  release.resolve();
  assert.equal(await first,'accepted');
  assert.equal(calls.length,2);
});

test('only the documented not-ready and throttled refusals allow retry, same notification key retained', async t => {
  for (const [http,code] of [[409,10206],[429,10004]]) {
    const {mock,add,consume,calls,log,retry,throttle}=await fixture(t);
    mock.submit=()=>failure(http,code);
    const job=await add();
    assert.equal(await consume(job),'ready');
    assert.equal(log().reason,'retryable');
    assert.equal(throttle(),undefined);
    assert.equal(await consume(job),'ignored');
    mock.submit=()=>success({delivered:[address]});
    assert.equal(await retry(),'accepted');
    assert.equal(log().status,'sent');
    assert.equal(log().reason,null);
    assert.equal(calls.length,2);
  }
});

test('unrelated subscription changes do not cancel a legitimate comment reply', async t => {
  const {add,consume,run,calls}=await fixture(t);
  const job=await add();
  run('UPDATE email_preferences SET newsletter=1,likes=1,updated_at=2');
  assert.equal(await consume(job),'accepted');
  assert.equal(calls.length,1);
});

test('a retry after withdrawal and resubscription never revives the original notification', async t => {
  const {mock,add,consume,calls,log,retry,run}=await fixture(t);
  mock.submit=()=>failure(409,10206);
  assert.equal(await consume(await add()),'ready');
  run('UPDATE email_preferences SET comment_reply=0,updated_at=2');
  run('UPDATE email_preferences SET comment_reply=1,updated_at=3');
  assert.equal(await retry(),'skipped');
  assert.equal(log().status,'skipped');
  assert.equal(calls.length,1);
});

test('permanent failures disable only a still-matching recipient and never affect a replacement address', async t => {
  for (const group of ['permanent_bounces','suppressed_recipients']) {
    for (const changed of [false,true]) {
      const {mock,add,consume,log,run,one,throttle}=await fixture(t);
      mock.submit=()=>{
        if (changed) run("UPDATE email_preferences SET cached_email='replacement@example.invalid'");
        return success({[group]:[address]});
      };
      assert.equal(await consume(await add()),'accepted');
      assert.equal(log().status,'failed');
      assert.equal(log().reason,group==='permanent_bounces'?'permanent_bounce':'suppressed');
      assert.equal(one('SELECT enabled FROM email_preferences').enabled,Number(changed));
      assert.equal(throttle(),undefined);
    }
  }
  const {mock,add,consume,log,one}=await fixture(t);
  mock.submit=()=>failure(400,10205);
  assert.equal(await consume(await add()),'dead');
  assert.equal(log().reason,'rejected');
  assert.equal(one('SELECT enabled FROM email_preferences').enabled,1);
});

test('ambiguous responses, transport errors and contradictory groups stay quarantined, without raw error details', async t => {
  for (const submit of [
    ()=>{throw Error('private provider error');},
    ()=>failure(503,10100),
    ()=>failure(429,10206),
    ()=>new Response('not json',{status:429}),
    ()=>success({queued:[address],delivered:[address]}),
    ()=>success({delivered:['different@example.invalid']}),
    ()=>success({delivered:[address],message_id:''}),
    ()=>success({}),
    ()=>Response.json({success:false,errors:[{code:10206}],result:{message_id:'ambiguous'}},{status:409}),
  ]) {
    const {mock,add,consume,log,calls,throttle}=await fixture(t);
    mock.submit=submit;
    const job=await add();
    assert.equal(await consume(job),'unknown');
    assert.equal(log().status,'pending');
    assert.equal(log().reason,'unknown');
    assert.equal(throttle(),undefined);
    assert.equal(await consume(job),'ignored');
    assert.equal(calls.length,1);
  }
});
