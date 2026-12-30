// Two isolated SQLite + workerd generations. Only the portable JSON archive
// and its separately pinned checksum are needed to build the second one.
import assert from 'node:assert/strict';
import {chatArchive,importChat} from '../../scripts/snapshot/chat-import.mjs';
import {checkChatBrowser} from './chat-client-browser.mjs';
import {historyData} from './chat-history-data.mjs';
import {waitTurns,withChat} from './chat-workerd.mjs';

const reconciled={objects:2,verifiedTurns:28};
const mismatch=/CHAT_RECONCILIATION_FAILED/;
const target=async worker=>({
  CHAT:(await worker.getEnv()).CHAT,list:()=>worker.listDurableObjectIds('CHAT'),
});
const list=async call=>(await call('listConversations',{limit:20})).page;
const inference=async worker=>(await worker.fetch('/test-model')).json();
const charges=db=>db.prepare("SELECT count(*) n FROM rate_limit_charges WHERE name='assistantQuestions'").first('n');

async function interruption({DB,as,worker},bindings,archive,checksum) {
  const {CHAT}=bindings;
  const {id}=archive.index[0];
  const corrupt=structuredClone(archive);
  corrupt.records[0].data.thread.turns[0].answer+='!';
  await assert.rejects(importChat(DB,bindings,corrupt,checksum,'rebuild'),mismatch);
  await assert.rejects(importChat(DB,bindings,archive,'0'.repeat(64),'rebuild'),mismatch);
  await assert.rejects(importChat(DB,bindings,archive,checksum,'verify'),mismatch);
  assert.equal(await DB.prepare('SELECT count(*) n FROM assistant_conversations').first('n'),0);
  assert.deepEqual(await bindings.list(),[]);

  // Stop between RPCs, after the first real 12-row transaction committed.
  let pages=0;
  const failing={
    idFromName:name=>CHAT.idFromName(name),
    getByName(name) {
      const stub=CHAT.getByName(name);
      return {stage(...args) {
        if (++pages===2) throw Error('SIMULATED_INTERRUPTION');
        return stub.stage(...args);
      }};
    },
  };
  await assert.rejects(importChat(DB,{...bindings,CHAT:failing},archive,checksum,'rebuild'),/SIMULATED_INTERRUPTION/);
  const storage=await worker.getDurableObjectStorage('CHAT',{name:id});
  assert.equal((await storage.exec('SELECT count(*) n FROM blog_turns'))[0].n,12);
  assert.equal(await DB.prepare('SELECT count(*) n FROM chat_directory').first('n'),0);
  for(const subject of ['memberE','memberF']) assert.deepEqual(await list(as(subject)),[]);
  await as('memberE')('getConversation',{conversationId:id},404);
  await assert.rejects(importChat(DB,bindings,archive,checksum,'verify'),mismatch);
}

async function readHistory({as,DB,worker},{retry,expected,conversations,options}) {
  const call=as('memberE'),other=as('memberF');
  const {conversationId}=retry;
  const [first,second]=conversations;
  for (const [read,{_id:id,title,updatedAt,threadId}] of [[call,first],[other,second]]) {
    assert.deepEqual(await list(read),[{id,title,updatedAt}]);
    assert.deepEqual(await read('getConversation',{conversationId:id}),{id,title,threadId,activeRun:null});
  }
  const data={conversationId};
  for(const [op,args] of [['getConversation',data],['listThreadMessages',{...data,limit:1}],
    ['sendMessage',retry],['cancel',data],['deleteConversation',data]]) {
    assert.equal(await other(op,args,404),'NOT_FOUND');
  }
  const foreign=await other('listThreadMessages',{conversationId:second._id,limit:2});
  assert.deepEqual(foreign.page.map(row=>row.order),[1,0]);
  const recent=await call('listThreadMessages',{...data,limit:20});
  assert.equal(recent.isDone,false);
  assert.equal(recent.page.length,20);
  const older=await call('listThreadMessages',{...data,limit:20,cursor:recent.continueCursor});
  assert.equal(older.isDone,true);
  const rows=[...recent.page,...older.page];
  assert.deepEqual(rows.map(t=>t.order),Array.from({length:26},(_,i)=>26-i));
  assert.equal(rows.at(-1).prompt,options.olderPrompt);
  assert.deepEqual(rows.slice(0,4).map(t=>t.status),['completed','canceled','completed','failed']);
  const latest=rows[0];
  assert.equal(latest.id,expected.runId);
  assert.equal(latest.prompt,retry.prompt);
  assert.equal(latest.quote,retry.quote);
  assert.equal(latest.answer,expected.answer);
  assert.deepEqual(latest.sources,[expected.source]);
  assert.equal(latest.toolCalls,1);
  assert.ok(!JSON.stringify(rows).includes(expected.hidden));
  for(const row of rows) for(const key of ['owner','requestId','promptId','contextAnswer','originalStreamId']) {
    assert.ok(!(key in row));
  }
  assert.equal(await call('sendMessage',retry),expected.runId);
  for (const key of ['prompt','quote']) {
    assert.equal(await call('sendMessage',{...retry,[key]:'修改后重试'},409),'REQUEST_CONFLICT');
  }
  assert.equal(await charges(DB),0);
  assert.deepEqual(await inference(worker),[]);
  return rows;
}

async function followUp({worker,as,DB},{retry,options,expected},browser) {
  const call=as('memberE'),{conversationId}=retry;
  if(browser) {
    const result=await checkChatBrowser((op,args)=>call(op,args),options);
    assert.equal(result.conversationId,conversationId);
  } else {
    await call('sendMessage',{conversationId,prompt:options.followUp,requestId:crypto.randomUUID()});
  }
  const next=await waitTurns(call,conversationId,'completed');
  assert.equal(next.order,27);
  assert.equal(next.prompt,options.followUp);
  assert.equal(next.answer,'可见回答4完成');
  const calls=await inference(worker);
  assert.equal(calls.length,1);
  assert.equal(calls[0][0].role,'system');
  assert.deepEqual(calls[0].slice(1).map(({role,content})=>({role,content})),
    [...expected.context,{role:'user',content:options.followUp}]);
  assert.equal(await charges(DB),1);
  const reconnected=as('memberE','phone');
  assert.deepEqual(await waitTurns(reconnected,conversationId,'completed'),next);
  assert.equal(await reconnected('sendMessage',retry),expected.runId);
  assert.equal((await inference(worker)).length,1);
}

async function remove({worker,as,DB},bindings,archive,checksum,{retry}) {
  const {conversationId}=retry;
  const call=as('memberE');
  // The live continuation alone already makes the original backup stale.
  await assert.rejects(importChat(DB,bindings,archive,checksum,'rebuild'),mismatch);
  assert.equal((await waitTurns(call,conversationId,'completed')).order,27);
  await call('deleteConversation',{conversationId});
  const phone=as('memberE','phone');
  await phone('getConversation',{conversationId},404);
  await phone('listThreadMessages',{conversationId,limit:1},404);
  await phone('sendMessage',retry,404);
  assert.deepEqual(await list(phone),[]);
  await assert.rejects(importChat(DB,bindings,archive,checksum,'rebuild'),mismatch);
  assert.deepEqual(await list(call),[]);
  assert.equal((await list(as('memberF'))).length,1);
  assert.equal(await DB.prepare('SELECT count(*) n FROM assistant_runs WHERE conversation_id=?').bind(conversationId).first('n'),0);
  const storage=await worker.getDurableObjectStorage('CHAT',{name:conversationId});
  assert.equal((await storage.exec('SELECT count(*) n FROM blog_turns'))[0].n,0);
}

let backup,checksum,checks,before;
await withChat(async env=>{
  const {snapshot,...fixture}=historyData(env.issuer);
  checks=fixture;
  const {archive,audit}=chatArchive(snapshot);
  assert.equal(audit.visibleMessages,54);
  backup=JSON.stringify(archive);
  checksum=archive.checksum;
  const bindings=await target(env.worker);
  await interruption(env,bindings,archive,checksum);
  assert.deepEqual(await importChat(env.DB,bindings,archive,checksum,'rebuild'),reconciled);
  const stored=await env.worker.getDurableObjectStorage('CHAT',{name:fixture.retry.conversationId});
  const verify=()=>importChat(env.DB,bindings,archive,checksum,'verify');
  await stored.exec("UPDATE blog_turns SET request='changed' WHERE seq=1");
  await assert.rejects(verify(),mismatch);
  await stored.exec("UPDATE blog_turns SET request=json_extract(data,'$.requestId') WHERE seq=1");
  await stored.exec("INSERT INTO blog_turns VALUES (9007199254740991,'extra','extra','{}')");
  await assert.rejects(verify(),mismatch);
  await stored.exec("DELETE FROM blog_turns WHERE run='extra'");
  assert.deepEqual(await importChat(env.DB,bindings,archive,checksum,'verify'),reconciled);
  const orphan=await env.worker.getDurableObjectStorage('CHAT',{name:'unlisted'});
  await orphan.exec("CREATE TABLE stray(id INTEGER PRIMARY KEY)");
  await assert.rejects(verify(),mismatch);
  before=await readHistory(env,checks);
  await followUp(env,checks,true);
  await remove(env,bindings,archive,checksum,checks);
},'history');

await withChat(async env=>{
  const bindings=await target(env.worker);
  assert.deepEqual(await bindings.list(),[]);
  const archive=JSON.parse(backup);
  assert.equal(await env.DB.prepare('SELECT count(*) n FROM identity_map').first('n'),0);
  assert.deepEqual(await importChat(env.DB,bindings,archive,checksum,'rebuild'),reconciled);
  assert.equal(await env.DB.prepare('SELECT count(*) n FROM identity_map').first('n'),2);
  assert.deepEqual(await importChat(env.DB,bindings,archive,checksum,'verify'),reconciled);
  assert.deepEqual(await readHistory(env,checks),before);
  // This time deletion is the only change. A stale rebuild must not
  // resurrect the removed conversation, even at directory version zero.
  const removed=checks.conversations[1]._id;
  await env.as('memberF')('deleteConversation',{conversationId:removed});
  await assert.rejects(importChat(env.DB,bindings,archive,checksum,'rebuild'),mismatch);
  assert.deepEqual(await list(env.as('memberF','phone')),[]);
  await followUp(env,checks,false);
},'history');
console.log('Chat history import, interruption, browser continuation, deletion and isolated JSON restore passed.');
