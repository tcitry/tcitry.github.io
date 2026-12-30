import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

import { PRODUCTION_CONVEX_URL } from '../scripts/reader-config.mjs';

const root = new URL('../',import.meta.url);
const bundle = await build({
  stdin:{resolveDir:fileURLToPath(root),contents:`
    export * from './worker/lib/email-preferences';
    export * from './worker/lib/email-token';
  `},
  platform:'node',format:'esm',bundle:true,write:false,
});
const {emailRequest, oneClick, freezeEmail, mergeUnsubscribes, sealEmailToken, openEmailToken, emailTokenDigest} =
  await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));

const issuer = 'https://issuer.invalid';
const user = name => ({owner:issuer+'|'+name,expiresAt:Number.MAX_SAFE_INTEGER,ready:true,isAdmin:name==='admin'});
const admin = user('admin'), bob = user('bob'), alice = {...user('alice'),email:' Alice@EXAMPLE.invalid '};
const none = {enabled:false,commentReply:false,likes:false,newComment:false,newsletter:false};
const all = {enabled:true,commentReply:true,likes:true,newComment:true,newsletter:true};
const denied = (promise,code) => assert.rejects(promise,e=>e.message===code);
function fixture(t, activate=true) {
  const sql = new DatabaseSync(':memory:');
  t.after(()=>sql.close());
  sql.exec('PRAGMA foreign_keys=ON');
  const migrations = new URL('migrations/',root);
  for (const file of readdirSync(migrations).filter(n=>/^000[1-9]_/.test(n)).sort()) {
    sql.exec(readFileSync(new URL(file,migrations),'utf8'));
  }
  sql.exec("INSERT INTO backend_environment VALUES(1,'dev')");
  if (activate) sql.exec("INSERT INTO email_runtime VALUES(1,'active',1)");
  const db = {
    withSession(mode) { assert.equal(mode,'first-primary'); return this; },
    prepare(query) {
      const stmt = sql.prepare(query);
      return {bind(...args) {return {
        first:async ()=>stmt.get(...args) ?? null,
        all:async ()=>({results:stmt.all(...args)}),
        run:()=>({meta:stmt.run(...args)}),
        execute:()=>stmt.columns().length ? {results:stmt.all(...args)} : {meta:stmt.run(...args)},
      };},
      first:async ()=>stmt.get() ?? null};
    },
    async batch(statements) {
      sql.exec('BEGIN');
      try {
        const results = statements.map(item=>item.execute());
        sql.exec('COMMIT');
        return results;
      } catch (e) { sql.exec('ROLLBACK'); throw e; }
    },
  };
  const env = {DB:db,APP_ENV:'dev',EMAIL_TOKEN_KEY:randomBytes(32).toString('hex'),
    CLERK_FRONTEND_API_URL:issuer,CONSULTATION_ADMIN_TOKEN_IDENTIFIER:admin.owner};
  const call = (who,name,body={})=>emailRequest(env,who,name,body);
  const row = who => sql.prepare('SELECT * FROM email_preferences WHERE owner=?').get(who.owner);
  const runtime = () => sql.prepare('SELECT * FROM email_runtime').get();
  const inbox = () => sql.prepare('SELECT * FROM email_unsubscribe_inbox ORDER BY seq').all();
  async function create(who=alice) {
    await call(who,'updateMine',all);
    return openEmailToken(env,who.owner,row(who).unsubscribe_token);
  }
  return {sql,db,env,call,row,runtime,inbox,create};
}

test('operator initializes a fresh restore paused, never guesses a missing generation', async t => {
  const {env,runtime}=fixture(t,false);
  assert.equal(await freezeEmail(env),1);
  assert.equal(runtime().mode,'frozen');
  assert.equal(await freezeEmail(env),1);
  assert.deepEqual(await mergeUnsubscribes(env,1,'target'),{done:true,watermark:0});
  assert.equal(runtime().mode,'active');
  const orphaned=fixture(t,false);
  orphaned.sql.exec("INSERT INTO email_unsubscribe_progress VALUES(1,'source',0)");
  await denied(freezeEmail(orphaned.env),'UNAVAILABLE');
  assert.equal(orphaned.runtime(),undefined);
});

test('preferences require an explicit active or frozen binding and an authenticated personal view', async t => {
  const {sql,env,call,row}=fixture(t,false);
  await denied(call(alice,'updateMine',all),'UNAVAILABLE');
  await denied(call(alice,'getMine'),'UNAVAILABLE');
  await denied(oneClick(env,'fixture',null),'UNAVAILABLE');
  sql.exec("INSERT INTO email_runtime VALUES(1,'active',1)");
  await denied(call(null,'updateMine',all),'UNAUTHENTICATED');
  await denied(call({...alice,expiresAt:Date.now()-1},'getMine'),'UNAUTHENTICATED');
  await denied(call(alice,'unknown'),'INVALID_INPUT');
  for (const patch of [{owner:bob.owner},{email:'bob@example.invalid'},{enabled:1},{newComment:null},{token:'a'}]) {
    await denied(call(alice,'updateMine',patch),'INVALID_INPUT');
  }
  assert.deepEqual(await call(alice,'getMine'),{...none,emailDisabled:false,isAdmin:false,
    cachedEmail:'alice@example.invalid',commentReplyDeliveryEnabled:false});
  assert.equal(row(alice),undefined);
});

test('verified email, defaults, role and bounce suppression survive unrelated changes without disclosing credentials', async t => {
  const {sql,env,call,row,create} = fixture(t);
  const token = await create();
  const envelope = row(alice).unsubscribe_token;
  assert.match(token,/^[0-9a-f]{48}$/);
  assert.equal(envelope.startsWith('v1.'+await emailTokenDigest(env,token)+'.'),true);
  assert.equal(envelope.includes(token),false);
  assert.deepEqual(await call(null,'getByToken',{token:' '+token+' '}),{...all,newComment:false,
    emailDisabled:false,cachedEmail:'alice@example.invalid',commentReplyDeliveryEnabled:false,isAdmin:false});
  assert.equal((await call(bob,'getMine')).enabled,false);
  const adm = await create(admin);
  assert.equal((await call(null,'getByToken',{token:adm})).newComment,true);
  assert.equal((await call(admin,'updateByToken',{token,newComment:true})).newComment,false);
  env.CONSULTATION_ADMIN_TOKEN_IDENTIFIER = '';
  assert.equal((await call(null,'updateByToken',{token:adm,newComment:false})).isAdmin,false);
  assert.equal((await call(null,'updateByToken',{token:adm,newComment:true})).newComment,false);
  sql.prepare('UPDATE email_preferences SET email_disabled_at=0 WHERE owner=?').run(alice.owner);
  const updated = await call({...alice,email:undefined},'updateMine',{likes:false});
  assert.equal(updated.emailDisabled,true);
  assert.equal(updated.cachedEmail,'alice@example.invalid');
  assert.equal((await call({...alice,email:'invalid'},'updateMine',{likes:true})).cachedEmail,'alice@example.invalid');
  const restored = await call({...alice,email:'new@example.invalid'},'updateMine',{enabled:true});
  assert.equal(restored.cachedEmail,'new@example.invalid');
  assert.equal(restored.emailDisabled,false);
  assert.equal(row(alice).unsubscribe_token,envelope);
  assert.equal((await call(null,'getByToken',{token})).cachedEmail,'new@example.invalid');
});

test('concurrent initial settings updates share a stable protected token and update only requested flags', async t => {
  const {call,row}=fixture(t);
  await Promise.all([call(alice,'updateMine',{likes:true}),call(alice,'updateMine',{newsletter:true})]);
  const stored = row(alice);
  assert.equal(stored.likes,1);
  assert.equal(stored.newsletter,1);
  assert.equal(stored.enabled,0);
  assert.equal(stored.comment_reply,0);
  assert.match(stored.unsubscribe_token,/^v1\./);
});

test('a stale runtime marker cannot reuse an earlier inbox after a reader opts back in', async t => {
  const {sql,env,call,create,row} = fixture(t);
  const token = await create();
  const first = await freezeEmail(env);
  await oneClick(env,token,null);
  await mergeUnsubscribes(env,first,'target');
  await call(alice,'updateMine',all);
  sql.exec("INSERT OR REPLACE INTO email_runtime VALUES(1,'active',1)");
  const next = await freezeEmail(env);
  assert.ok(next>first);
  assert.equal((await call(alice,'getMine')).enabled,true);
  await oneClick(env,token,'likes');
  assert.equal((await mergeUnsubscribes(env,next,'target')).done,true);
  assert.equal(row(alice).enabled,1);
  assert.equal(row(alice).likes,0);
});

test('a frozen window refuses unopenable envelopes and keeps an independently disabled address suspended', async t => {
  const {sql,env,call,create,row,inbox} = fixture(t);
  const token = await create();
  const {unsubscribe_token}=row(alice);
  sql.prepare('UPDATE email_preferences SET unsubscribe_token=?,email_disabled_at=0 WHERE owner=?')
    .run(unsubscribe_token+'aa',alice.owner);
  const batch = await freezeEmail(env);
  await denied(call(alice,'updateMine',{enabled:false}),'UNAVAILABLE');
  await denied(oneClick(env,token,null),'UNAVAILABLE');
  assert.deepEqual(inbox(),[]);
  sql.prepare('UPDATE email_preferences SET unsubscribe_token=? WHERE owner=?').run(unsubscribe_token,alice.owner);
  await oneClick(env,token,null);
  assert.equal((await mergeUnsubscribes(env,batch,'target')).done,true);
  assert.equal(row(alice).email_disabled_at,0);
  assert.equal(row(alice).enabled,0);
});

test('legacy one-click category, old all-unsubscribe and interactive default are distinct and idempotent', async t => {
  const {sql,env,call,row,create}=fixture(t);
  const token = await create(admin);
  const future = Date.now()+30_000;
  sql.prepare('UPDATE email_preferences SET updated_at=?').run(future);
  for (const category of ['likes','newComment','commentReply','newsletter']) {
    const before = await call(admin,'getMine');
    const stamp = row(admin).updated_at;
    await oneClick(env,token,category);
    await oneClick(env,token,category);
    assert.equal(row(admin).updated_at,stamp+1);
    assert.deepEqual(await call(admin,'getMine'),{...before,[category]:false});
  }
  await call(null,'updateByToken',{token,...all});
  const before = await call(admin,'getMine');
  const after = await call(null,'unsubscribeByToken',{token});
  assert.deepEqual(after,{...before,commentReply:false});
  await oneClick(env,token,null);
  const stamp = row(admin).updated_at;
  await oneClick(env,token,null);
  assert.equal(row(admin).updated_at,stamp);
  assert.deepEqual(await call(admin,'getMine'),{...before,...none});
});

test('invalid tokens or categories and conflicting authority never fall back to all-unsubscribe', async t => {
  const {env,call,row,create}=fixture(t);
  const token=await create();
  const before = row(alice);
  for (const bad of ['', ' '.repeat(4), 'x'.repeat(129), 'n\0ul', 'missing']) {
    assert.equal(await call(null,'getByToken',{token:bad}),null);
    await denied(oneClick(env,bad,null),'INVALID_TOKEN');
    await denied(call(null,'updateByToken',{token:bad,enabled:false}),'INVALID_TOKEN');
  }
  for (const kind of ['enabled','ALL','all','', 'commentreply','constructor','__proto__']) {
    await denied(oneClick(env,token,kind),'INVALID_INPUT');
    await denied(call(null,'unsubscribeByToken',{token,all:true,category:kind}),'INVALID_INPUT');
  }
  await denied(call(null,'updateByToken',{token,cachedEmail:'fake@example.invalid'}),'INVALID_INPUT');
  await denied(call(null,'unsubscribeByToken',{token,all:'true'}),'INVALID_INPUT');
  assert.deepEqual(row(alice),before);
});

test('token lookup uses the unique keyed digest, rejects duplicate envelopes and authenticates the owner', async t => {
  const {sql,env,call,create}=fixture(t);
  const token=await create();
  await create(bob);
  const duplicate = await sealEmailToken(env,bob.owner,token);
  assert.throws(()=>sql.prepare('UPDATE email_preferences SET unsubscribe_token=? WHERE owner=?')
    .run(duplicate,bob.owner),/UNIQUE/);
  const plan = sql.prepare(`EXPLAIN QUERY PLAN SELECT owner FROM email_preferences
    WHERE substr(unsubscribe_token,1,3)='v1.' AND substr(unsubscribe_token,4,64)=?`).all(await emailTokenDigest(env,token));
  assert.ok(plan.some(row=>row.detail.includes('email_token_digest')));
  sql.prepare('UPDATE email_preferences SET owner=? WHERE owner=?').run('another',alice.owner);
  await denied(call(null,'getByToken',{token}),'UNAVAILABLE');
  await denied(oneClick(env,token,null),'UNAVAILABLE');
  assert.equal(sql.prepare("SELECT enabled FROM email_preferences WHERE owner='another'").get().enabled,1);
});

test('receipt acceptance and both route changes honor the same D1 window and the database clock', async t => {
  const {db,sql,call,row,env,create}=fixture(t);
  const token = await create();
  const original = db.batch;
  db.batch = statements=>{
    sql.exec("UPDATE email_runtime SET mode='frozen',batch=batch+1");
    return original(statements);
  };
  await denied(oneClick(env,token,'likes'),'UNAVAILABLE');
  assert.equal(row(alice).likes,1);
  db.batch = original;
  const batch = await freezeEmail(env);
  assert.equal((await mergeUnsubscribes(env,batch,'target')).done,true);
  const now = Date.now();
  const real = Date.now;
  Date.now = ()=>now-60_000;
  try {
    await denied(call({...alice,expiresAt:now-10},'updateMine',{likes:false}),'UNAVAILABLE');
    assert.equal(row(alice).likes,1);
  } finally { Date.now=real; }
});

test('freeze deduplicates explicit and manual opt-outs without mutating the source image or storing link secrets', async t => {
  const {sql,env,call,row,create,runtime,inbox}=fixture(t);
  const token=await create();
  const before=row(alice);
  const batch=await freezeEmail(env);
  assert.equal(batch,2);
  await oneClick(env,token,'commentReply');
  await oneClick(env,token,'commentReply');
  assert.equal(await freezeEmail(env),batch);
  assert.equal((await call(null,'unsubscribeByToken',{token})).commentReply,false);
  await call(alice,'updateMine',{enabled:false});
  await call(null,'updateByToken',{token,newsletter:false});
  await denied(call(alice,'updateMine',{enabled:true}),'UNAVAILABLE');
  await denied(call(null,'updateByToken',{token,likes:false,commentReply:true}),'UNAVAILABLE');
  await denied(oneClick(env,'unsynchronized',null),'INVALID_TOKEN');
  assert.deepEqual(row(alice),before);
  const receipts=inbox();
  assert.deepEqual(receipts.map(r=>r.category),['commentReply','enabled','newsletter']);
  assert.ok(receipts.every(r=>r.batch===batch && r.digest.length===64));
  for (const fragment of [token,before.unsubscribe_token,alice.owner,before.cached_email]) {
    assert.ok(!JSON.stringify(receipts).includes(fragment));
  }
  assert.equal((await call(alice,'getMine')).enabled,false);
  assert.equal((await call(null,'getByToken',{token})).newsletter,false);
  assert.throws(()=>sql.exec("UPDATE email_runtime SET mode='active'"),/EMAIL_MERGE_INCOMPLETE/);
  assert.throws(()=>sql.exec("INSERT OR REPLACE INTO email_runtime VALUES(1,'active',1)"),/EMAIL_MERGE_INCOMPLETE/);
  assert.throws(()=>sql.exec('DELETE FROM email_runtime'),/EMAIL_MERGE_INCOMPLETE/);
  const result = await mergeUnsubscribes(env,batch,'target');
  assert.deepEqual(result,{done:true,watermark:receipts.at(-1).seq});
  assert.deepEqual(await mergeUnsubscribes(env,batch,'target'),result);
  assert.equal(runtime().mode,'active');
  assert.equal(row(alice).enabled,0);
  assert.equal(row(alice).likes,1);
  assert.equal(row(alice).newsletter,0);
  assert.equal(row(alice).comment_reply,0);
  assert.equal(row(alice).unsubscribe_token,before.unsubscribe_token);
  await call(alice,'updateMine',{enabled:true,commentReply:true});
  const next=await freezeEmail(env);
  assert.equal(next,batch+1);
  await denied(mergeUnsubscribes(env,batch,'target'),'UNAVAILABLE');
  await oneClick(env,token,'commentReply');
  assert.equal(inbox().length,4);
  assert.equal((await mergeUnsubscribes(env,next,'target')).done,true);
  assert.equal(row(alice).enabled,1);
  assert.equal(row(alice).comment_reply,0);
});

test('a failed target transaction cannot acknowledge an opt-out and a bounded replay resumes in order', async t => {
  const {sql,env,create,runtime,inbox}=fixture(t);
  const tokens = await Promise.all(Array.from({length:17},(_,i)=>create(user('reader-'+i))));
  const batch = await freezeEmail(env);
  for (const token of tokens) await oneClick(env,token,null);
  sql.exec(`CREATE TRIGGER fail_progress BEFORE UPDATE ON email_unsubscribe_progress
    WHEN NEW.watermark>0 BEGIN SELECT RAISE(ABORT,'TEST_FAILURE'); END`);
  await assert.rejects(mergeUnsubscribes(env,batch,'target'),/TEST_FAILURE/);
  assert.equal(runtime().mode,'frozen');
  assert.equal(sql.prepare('SELECT count(*) n FROM email_preferences WHERE enabled=1').get().n,17);
  sql.exec('DROP TRIGGER fail_progress');
  const first = await mergeUnsubscribes(env,batch,'target');
  assert.deepEqual(first,{done:false,watermark:inbox()[15].seq});
  assert.equal(runtime().mode,'frozen');
  assert.equal((await mergeUnsubscribes(env,batch,'target')).done,true);
  assert.equal(runtime().mode,'active');
  assert.equal(sql.prepare('SELECT count(*) n FROM email_preferences WHERE enabled=1 OR likes=1').get().n,0);
});

test('an unresolved or rotated target token stops the release and cannot silently skip an earlier receipt', async t => {
  const {sql,env,create,row,runtime}=fixture(t);
  const token=await create(), other=await create(bob);
  const batch=await freezeEmail(env);
  await oneClick(env,token,null);
  await oneClick(env,other,'likes');
  sql.prepare('UPDATE email_preferences SET unsubscribe_token=? WHERE owner=?')
    .run(await sealEmailToken(env,alice.owner,'rotated'),alice.owner);
  await denied(mergeUnsubscribes(env,batch,'target'),'INVALID_TOKEN');
  assert.equal(runtime().mode,'frozen');
  assert.equal(row(bob).likes,1);
  sql.prepare('UPDATE email_preferences SET unsubscribe_token=? WHERE owner=?')
    .run(await sealEmailToken(env,alice.owner,token),alice.owner);
  assert.equal((await mergeUnsubscribes(env,batch,'target')).done,true);
  assert.equal(row(alice).enabled,0);
  assert.equal(row(bob).likes,0);
});

test('Convex source only: rollback directs master-only and full opt-outs to the guarded mutation and checks acknowledged saves', async t => {
  const {env,create,call,runtime}=fixture(t);
  const token=await create();
  const batch=await freezeEmail(env);
  await call(null,'updateByToken',{token,enabled:false});
  await oneClick(env,token,null);
  const seen=[];
  const {sourceReplayer}=await import('../scripts/email-source-replay.mjs');
  const config={PUBLIC_CONVEX_URL:PRODUCTION_CONVEX_URL,
    CONVEX_DEPLOY_KEY:'prod:'+new URL(PRODUCTION_CONVEX_URL).hostname.split('.')[0]+'|dummy'};
  assert.throws(()=>sourceReplayer({...config,PUBLIC_CONVEX_URL:'https://other.invalid'}));
  const replay=sourceReplayer(config,async (url,init)=>{
    const body=JSON.parse(init.body);
    seen.push([url,init.redirect,body.path,body.args]);
    return Response.json({status:'success',value:seen.length>1});
  });
  await denied(mergeUnsubscribes(env,batch,'source',replay),'UNAVAILABLE');
  assert.equal(runtime().mode,'frozen');
  assert.deepEqual(await mergeUnsubscribes(env,batch,'source',replay),{done:true,watermark:2});
  assert.deepEqual(seen,['enabled','enabled',null].map(category=>[
    PRODUCTION_CONVEX_URL+'/api/mutation','error','emailPreferences:replayFrozenOptOut',[{token,category}]]));
});

test('source rollback requires durable acknowledgements, redacts failures and catches receipts arriving during replay', async t => {
  const {env,create,runtime,call,inbox}=fixture(t);
  const token=await create(),other=await create(bob);
  const batch=await freezeEmail(env);
  await oneClick(env,token,null);
  await call(bob,'updateMine',{enabled:false});
  await denied(mergeUnsubscribes(env,batch,'source',async ()=>false),'UNAVAILABLE');
  await denied(mergeUnsubscribes(env,batch,'source',async value=>{throw Error(value);}), 'UNAVAILABLE');
  await denied(mergeUnsubscribes(env,batch,'target'),'UNAVAILABLE');
  assert.equal(runtime().mode,'frozen');
  const accepted = [];
  const forward = async (value,category)=>{
    accepted.push([value,category]);
    if (accepted.length===1) await oneClick(env,other,'newsletter');
    return true;
  };
  const first = await mergeUnsubscribes(env,batch,'source',forward);
  assert.deepEqual(first,{done:false,watermark:inbox()[1].seq});
  assert.equal(runtime().mode,'frozen');
  const last=await mergeUnsubscribes(env,batch,'source',forward);
  assert.deepEqual(last,{done:true,watermark:inbox()[2].seq});
  assert.equal(runtime().mode,'source');
  assert.deepEqual(await mergeUnsubscribes(env,batch,'source',forward),last);
  assert.deepEqual(accepted,[[token,null],[other,'enabled'],[other,'newsletter']]);
  await denied(call(alice,'getMine'),'UNAVAILABLE');
  await denied(oneClick(env,token,'likes'),'UNAVAILABLE');
  await denied(mergeUnsubscribes(env,batch,'target'),'UNAVAILABLE');
});

test('rollback starts from zero even if a partial migration already applied some opt-outs to D1', async t => {
  const {sql,env,create,runtime}=fixture(t);
  const token=await create(), other=await create(bob);
  const batch=await freezeEmail(env);
  await oneClick(env,token,'likes');
  await oneClick(env,other,null);
  sql.exec(`CREATE TRIGGER fail_second BEFORE UPDATE ON email_unsubscribe_progress
    WHEN NEW.watermark>1 BEGIN SELECT RAISE(ABORT,'TEST_FAILURE'); END`);
  await assert.rejects(mergeUnsubscribes(env,batch,'target'),/TEST_FAILURE/);
  sql.exec('DROP TRIGGER fail_second');
  const received=[];
  const result=await mergeUnsubscribes(env,batch,'source',async (token,category)=>{
    received.push([token,category]);
    return true;
  });
  assert.equal(result.done,true);
  assert.equal(runtime().mode,'source');
  assert.deepEqual(received,[[token,'likes'],[other,null]]);
});
