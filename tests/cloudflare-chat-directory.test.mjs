import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readdirSync, readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';

const root = new URL('../',import.meta.url);
const bundle = await build({
  stdin:{resolveDir:fileURLToPath(root), contents:`
    export * from './worker/chat/directory';
    export * from './worker/chat/catalog';
  `},
  platform:'node',bundle:true,write:false,format:'esm',metafile:true,
  plugins:[{name:'test-private-rpc',setup(builder) {
    builder.onResolve({filter:/^\.\/stub$/},()=>({path:'agent',namespace:'fixture'}));
    builder.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:'export const chatStub=(env,id)=>env.agent(id);'}));
  }}],
});
assert.ok(!Object.keys(bundle.metafile.inputs).some(file=>/convex/i.test(file)));
const {chatRequest,checkBinding,chargeQuestion,publishDirectory} =
  await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'));
const alice = {owner:'https://issuer.invalid|alice',expiresAt:Number.MAX_SAFE_INTEGER};
const bob = {...alice,owner:'https://issuer.invalid|bob',isAdmin:true};
const denied = (promise,code) => assert.rejects(promise, e=>e.message===code);

function fixture(t) {
  const sql = new DatabaseSync(':memory:');
  t.after(()=>sql.close());
  sql.exec('PRAGMA foreign_keys=ON');
  const migrations = new URL('migrations/',root);
  for (const file of readdirSync(migrations).filter(n=>/^\d{4}_.*\.sql$/.test(n)).sort())
    sql.exec(readFileSync(new URL(file,migrations),'utf8'));
  const DB = {
    withSession(mode) {assert.equal(mode,'first-primary'); return this;},
    prepare(query) {
      const stmt = sql.prepare(query);
      return {bind(...args) {return {
        first:async ()=>stmt.get(...args) ?? null,
        all:async ()=>({results:stmt.all(...args)}),
        run:()=>({meta:stmt.run(...args)}),
        execute:()=>stmt.columns().length ? {results:stmt.all(...args)} : {meta:stmt.run(...args)},
      };}};
    },
    async batch(statements) {
      sql.exec('BEGIN');
      try {
        const results = statements.map(s=>s.execute());
        sql.exec('COMMIT');
        return results;
      } catch (e) {sql.exec('ROLLBACK'); throw e;}
    },
  };
  const calls = [];
  const env = {DB,agent(id) {
    const call = {id};
    calls.push(call);
    return {async command(binding,action,input) {
      assert.equal(binding.id,id);
      Object.assign(call,{binding,action,input});
      if (env.onCommand) return env.onCommand(call);
      return {ok:true,data:action==='getConversation' ? {id} : null};
    }};
  }};
  const request = (action,input,user=alice)=>chatRequest(env,user,action,input);
  const create = (requestId=randomUUID(),user)=>request('createConversation',{requestId},user);
  const list = (cursor=null,user,limit=2)=>request('listConversations',{limit,cursor},user);
  const count = table=>sql.prepare('SELECT count(*) AS n FROM '+table).get().n;
  const bind = id=>({...alice,id,...sql.prepare(`
    SELECT owner,thread_id AS threadId,title,updated_at AS updatedAt,version,manifest
      FROM assistant_conversations JOIN chat_directory ON conversation_id=id WHERE id=?
  `).get(id)});
  const history = (id,user=alice)=>sql.prepare('INSERT INTO assistant_conversations VALUES(?,1.25,?,?,?,1,1,NULL)')
    .run(id,user.owner,'thread_'+id,'title '+id);
  const activate = id=>sql.prepare('INSERT INTO chat_directory(conversation_id) VALUES(?)').run(id);
  return {env,sql,DB,calls,request,create,list,count,bind,history,activate};
}

test('new conversations commit ownership, activation and a single per-account charge together',async t=>{
  const {create,sql,count,list,calls}=fixture(t);
  const key=randomUUID();
  const [id,retry]=await Promise.all([create(key),create(key)]);
  assert.equal(retry,id);
  assert.equal(count('chat_directory'),1);
  assert.equal(count('rate_limit_charges'),1);
  assert.equal((await list()).page[0].title,'新对话');
  assert.notEqual(await create(key,bob),id);
  sql.exec("CREATE TRIGGER fail BEFORE INSERT ON chat_directory BEGIN SELECT RAISE(ABORT,'TEST_FAILURE'); END;");
  await assert.rejects(create(),/TEST_FAILURE/);
  assert.equal(count('rate_limit_charges'),2);
  assert.equal(count('assistant_conversations'),2);
  sql.exec('DROP TRIGGER fail');
  await create();
  await create();
  await denied(create(),'RATE_LIMITED');
  assert.equal(await create(key),id);
  assert.equal(count('operation_receipts'),4);
  assert.deepEqual(calls,[]);
});

test('unverified imports are hidden, active runs cannot activate and stable cursors are account scoped',async t=>{
  const {sql,history,activate,list,request,calls}=fixture(t);
  for (const id of ['a','b','c','pending']) history(id);
  history('other',bob);
  assert.deepEqual(await list(),{page:[],continueCursor:'',isDone:true});
  await denied(request('getConversation',{conversationId:'pending'}),'NOT_FOUND');
  await denied(request('deleteConversation',{conversationId:'pending'}),'NOT_FOUND');
  sql.prepare(`INSERT INTO assistant_runs(id,creation_time,conversation_id,owner,request_id,prompt_message_id,
     prompt_order,status,sources,created_at,deadline_at) VALUES('job',1,'pending',?,'req','msg',1,'queued','[]',1,2)`).run(alice.owner);
  assert.throws(()=>activate('pending'),/CHAT_DIRECTORY_CONFLICT/);
  for (const id of ['a','b','c','other']) activate(id);
  const first=await list();
  assert.equal(first.isDone,false);
  assert.deepEqual(first.page,[{id:'c',title:'title c',updatedAt:1},{id:'b',title:'title b',updatedAt:1}]);
  assert.deepEqual(await list(first.continueCursor),{page:[{id:'a',title:'title a',updatedAt:1}],continueCursor:'',isDone:true});
  await denied(list(first.continueCursor,bob),'INVALID_INPUT');
  await denied(list('not_a_cursor'),'INVALID_INPUT');
  assert.deepEqual(calls,[]);
});

test('an imported Agent must match its immutable manifest even if a matching conversation id is reused',async t=>{
  const {sql,history,DB,request,calls,bind,count}=fixture(t);
  const conversationId='imported';
  history(conversationId);
  const manifest='f'.repeat(64);
  sql.prepare('INSERT INTO chat_directory(conversation_id,manifest) VALUES(?,?)').run(conversationId,manifest);
  await request('getConversation',{conversationId});
  const current=calls[0].binding;
  assert.equal(current.manifest,manifest);
  assert.equal(current.version,0);
  await publishDirectory(DB,{...current,title:'latest'},5);
  assert.equal(await checkBinding(DB,current),true);
  for (const mark of [null,undefined,'bad']) {
    const other={...current,manifest:mark};
    assert.equal(await checkBinding(DB,other,true),false);
    await denied(chargeQuestion(DB,other,randomUUID()),'NOT_FOUND');
    await publishDirectory(DB,{...other,title:'stale'},6);
  }
  assert.equal(bind(conversationId).title,'latest');
  assert.equal(bind(conversationId).version,5);
  assert.equal(count('rate_limit_charges'),0);
  assert.throws(()=>sql.exec('UPDATE chat_directory SET manifest=NULL'),/CHAT_DIRECTORY_CONFLICT/);
});

test('only authenticated owners reach a private Agent with an exact action-specific payload',async t=>{
  const {create,request,calls,bind}=fixture(t);
  const conversationId=await create();
  const requestId=randomUUID();
  const send={conversationId,requestId,prompt:'test'};
  const messages={conversationId,limit:20};
  for (const user of [null,{...alice,expiresAt:0},{...alice,expiresAt:NaN}])
    await denied(request('getConversation',{conversationId},user),'UNAUTHENTICATED');
  for (const action of ['getConversation','deleteConversation','sendMessage','listThreadMessages','cancel'])
    await denied(request(action,action==='sendMessage' ? send : action==='listThreadMessages' ? messages : {conversationId},bob),'NOT_FOUND');
  for (const extra of [{messages:[]},{tools:[]},{model:'other'},{owner:bob.owner},{threadId:'spoof'},
    {prompt:' ',quote:''},{prompt:'\0'},{prompt:'\ud800'},{prompt:'x'.repeat(2001)},{quote:'x'.repeat(2001)},
    {requestId:'short'},{requestId:null}])
    await denied(request('sendMessage',{...send,...extra}),'INVALID_INPUT');
  for (const extra of [{limit:0},{limit:51},{limit:1.2},{cursor:{}},{streamId:'other'}])
    await denied(request('listThreadMessages',{...messages,...extra}),'INVALID_INPUT');
  await denied(request('saveMessages',{conversationId}),'INVALID_INPUT');
  await denied(request('createConversation',{requestId,owner:bob.owner}),'INVALID_INPUT');
  await denied(request('getConversation',{conversationId,threadId:'spoof'}),'INVALID_INPUT');
  assert.deepEqual(calls,[]);
  await request('sendMessage',{...send,prompt:' ',quote:' q '});
  assert.deepEqual(calls[0],{id:conversationId,binding:bind(conversationId),action:'sendMessage',input:{...send,prompt:'',quote:'q'}});
  await request('listThreadMessages',messages);
  assert.deepEqual(calls[1].input,{...messages,cursor:null});
});

test('question receipts survive retry and enforce a shared owner limit without charging foreign threads',async t=>{
  const {DB,create,bind,count,request}=fixture(t);
  const a=bind(await create()),b=bind(await create()),key=randomUUID();
  await denied(chargeQuestion(DB,{...a,owner:bob.owner},key),'NOT_FOUND');
  await denied(chargeQuestion(DB,{...a,threadId:b.threadId},key),'NOT_FOUND');
  await Promise.all([chargeQuestion(DB,a,key),chargeQuestion(DB,a,key),chargeQuestion(DB,b,key)]);
  await chargeQuestion(DB,a,randomUUID());
  await chargeQuestion(DB,b,randomUUID());
  await denied(chargeQuestion(DB,a,randomUUID()),'RATE_LIMITED');
  await chargeQuestion(DB,a,key);
  assert.equal(count('rate_limit_charges'),6);
  await request('deleteConversation',{conversationId:a.id});
  await denied(chargeQuestion(DB,a,key),'NOT_FOUND');
  assert.equal(count('rate_limit_charges'),6);
});

test('catalog updates are versioned, atomic and cannot change another binding',async t=>{
  const {DB,sql,list,bind,create}=fixture(t);
  const b=bind(await create());
  const state=()=>sql.prepare('SELECT version FROM chat_directory').get().version;
  await publishDirectory(DB,{...b,owner:bob.owner},3);
  await publishDirectory(DB,{...b,threadId:'wrong'},4);
  assert.equal(state(),0);
  sql.exec("CREATE TRIGGER fail BEFORE UPDATE ON chat_directory BEGIN SELECT RAISE(ABORT,'TEST_FAILURE'); END;");
  const change={...b,title:'second',updatedAt:b.updatedAt+4};
  await assert.rejects(publishDirectory(DB,change,2),/TEST_FAILURE/);
  assert.equal(state(),0);
  assert.equal(bind(b.id).title,b.title);
  sql.exec('DROP TRIGGER fail');
  await publishDirectory(DB,change,2);
  await publishDirectory(DB,b,1);
  await publishDirectory(DB,b,2);
  assert.equal(state(),2);
  assert.deepEqual((await list()).page,[{id:b.id,title:change.title,updatedAt:change.updatedAt}]);
  assert.throws(()=>sql.exec("UPDATE assistant_conversations SET owner='different'"),/CHAT_DIRECTORY_CONFLICT/);
  assert.throws(()=>sql.exec("UPDATE chat_directory SET version=1"),/CHAT_DIRECTORY_CONFLICT/);
});

test('delete wins over stale replies, failed cleanup, late publications and replayed creation',async t=>{
  const {env,DB,sql,request,create,list,bind,calls}=fixture(t);
  const key=randomUUID();
  const conversationId=await create(key);
  const b=bind(conversationId);
  env.onCommand=async ({action})=>{
    if (action==='deleteConversation') {
      assert.equal(await checkBinding(DB,b),false);
      assert.equal(await checkBinding(DB,b,true),true);
      return {ok:false,code:'UNAVAILABLE'};
    }
    await denied(request('deleteConversation',{conversationId}),'UNAVAILABLE');
    return {ok:true,data:'late reply'};
  };
  await denied(request('getConversation',{conversationId}),'NOT_FOUND');
  delete env.onCommand;
  await request('deleteConversation',{conversationId});
  await denied(request('cancel',{conversationId}),'NOT_FOUND');
  await denied(request('listThreadMessages',{conversationId,limit:10}),'NOT_FOUND');
  await denied(create(key),'NOT_FOUND');
  assert.equal(calls.length,3);
  await publishDirectory(DB,{...b,title:'late update'},99);
  assert.equal(bind(conversationId).title,b.title);
  assert.deepEqual((await list()).page,[]);
  for (const statement of ['UPDATE chat_directory SET deleted_at=NULL','DELETE FROM chat_directory',
    'INSERT OR REPLACE INTO chat_directory(conversation_id) SELECT id FROM assistant_conversations'])
    assert.throws(()=>sql.exec(statement),/CHAT_DIRECTORY_CONFLICT/);
});
