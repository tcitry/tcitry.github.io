import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {build} from 'esbuild';
import {buildChatClient} from './fixtures/chat-client-browser.mjs';

const bundle=await build({
  stdin:{resolveDir:process.cwd(),contents:`
    export * from './src/components/chat/worker-chat';
    export {createWorkerSession} from './src/components/auth/worker-session';
  `},platform:'node',bundle:true,write:false,format:'esm',
});
const {createChatClient,createWorkerSession}=await import('data:text/javascript;base64,'+
  Buffer.from(bundle.outputFiles[0].contents).toString('base64'));

const summary={id:'chat',title:'历史对话',updatedAt:1};
const detail={id:'chat',threadId:'old-thread',title:summary.title,activeRun:null};
const turn=(n,extra={})=>({id:'run-'+n,order:n,prompt:'原文'+n,quote:null,answer:'答案'+n,status:'completed',
  phase:null,error:null,sources:[],toolCalls:0,createdAt:100,completedAt:200,...extra});
const page=(rows,next='')=>({page:rows,isDone:!next,continueCursor:next});
const flush=()=>new Promise(resolve=>setImmediate(resolve));
function fixture(t,handler) {
  const calls=[];
  let userId='reader';
  const session=createWorkerSession({
    current:()=>({userId,sessionId:'test'}),getToken:async({skipCache})=>skipCache?'fresh':'first',
  },async(url,init)=>{
    const action=url.split('/').pop();
    const args=JSON.parse(init.body);
    calls.push({url,action,args,init});
    const data=await handler(action,args,init);
    return data instanceof Response?data:Response.json(data);
  });
  t.after(()=>session.close());
  const client=createChatClient(session);
  return {session,client,calls,switchUser(){userId='other';}};
}
function watch(t,resource) {
  const stop=resource.subscribe(()=>{});
  t.after(stop);
  return resource.getSnapshot;
}

test('isolated AssistantWorkspace, AgentChat and dependencies bundle without a legacy runtime',async()=>{
  const code=await buildChatClient();
  assert.doesNotMatch(code,/\.convex\.(cloud|site)|@convex-dev\/agent/);
});
test('session refresh replays the same body and only permits named same-origin operations',async t=>{
  const args={conversationId:'chat',requestId:randomUUID(),prompt:'test'};
  const {client,calls,session}=fixture(t,(_action,_args,init)=>init.headers.authorization==='Bearer first'
    ?Response.json({code:'UNAUTHENTICATED'},{status:401}):'run');
  await assert.rejects(session.assistant('../unsafe',{},session.signal),{message:'UNKNOWN_VIEW'});
  assert.equal(await client.write('sendMessage',args),'run');
  assert.equal(calls.length,2);
  for(const {url,init} of calls) {
    assert.equal(url,'/api/v1/assistant/sendMessage');
    assert.equal(init.method,'POST');
    assert.equal(init.cache,'no-store');
    assert.equal(init.mode,'same-origin');
    assert.equal(init.redirect,'error');
    assert.equal(init.credentials,'omit');
    assert.deepEqual(JSON.parse(init.body),args);
  }
});
test('ambiguous create can be retried and a successful create gets a fresh key on the next attempt',async t=>{
  let fail=true;
  const {client,calls}=fixture(t,()=>{
    if(fail) throw Error('PRIVATE');
    return 'chat';
  });
  await assert.rejects(client.write('createConversation'),error=>!error.data.message.includes('PRIVATE'));
  fail=false;
  await client.write('createConversation');
  await client.write('createConversation');
  assert.equal(calls[0].args.requestId,calls[1].args.requestId);
  assert.notEqual(calls[1].args.requestId,calls[2].args.requestId);
});
test('a deleted or conflicting create receipt stops replaying after a definitive rejection',async t=>{
  for (const [code,status] of [['NOT_FOUND',404],['REQUEST_CONFLICT',409]]) {
    let lost;
    const {client,calls}=fixture(t,(_action,{requestId})=>{
      if (!lost) {lost=requestId; throw Error('OFFLINE');}
      if (requestId===lost) return Response.json({code},{status});
      return 'fresh';
    });
    await assert.rejects(client.write('createConversation'),{message:'UNAVAILABLE'});
    await assert.rejects(client.write('createConversation'),{message:code});
    assert.equal(calls[1].args.requestId,lost);
    assert.equal(await client.write('createConversation'),'fresh');
    assert.notEqual(calls[2].args.requestId,lost);
  }
});
test('the legacy timeout notice survives while private failure details are replaced',async t=>{
  const timeout='回答已超时，请重新提问。';
  const {client}=fixture(t,action=>action==='getConversation'?detail:page([
    turn(3,{status:'failed',error:timeout}),
    turn(2,{status:'failed',error:timeout+' PRIVATE'}),
    turn(1,{status:'completed',error:timeout}),
  ]));
  const read=watch(t,client.thread('chat'));
  await flush();
  assert.deepEqual(read().results.map(row=>row.error),[timeout,'回答暂时无法完成，请稍后重新提问。',null]);
});
test('stream snapshots and metadata share a request, resume after loss, and discard internal fields',async t=>{
  let rows=[turn(1,{answer:'partial',status:'running',phase:'writing',completedAt:null})];
  let offline=false;
  const {client,calls}=fixture(t,(name,args)=>{
    if(offline)throw Error('OFFLINE');
    if(name==='getConversation')return detail;
    assert.equal(name,'listThreadMessages');
    assert.equal(args.conversationId,'chat');
    return page(rows);
  });
  const view=client.thread('chat');
  const read=watch(t,view);
  watch(t,client.thread('chat'));
  await flush();
  assert.equal(calls.length,2);
  assert.equal(read().conversation.activeRun.id,'run-1');
  assert.equal(read().results[0].answer,'partial');
  offline=true;
  await view.refresh();
  assert.equal(read().results[0].answer,'partial');
  offline=false;
  rows=[turn(1,{requestId:'PRIVATE',owner:'PRIVATE',tools:['PRIVATE'],error:'PRIVATE'})];
  await view.refresh();
  assert.equal(read().conversation.activeRun,null);
  assert.deepEqual(read().results,[turn(1)]);
  assert.ok(!JSON.stringify(read()).includes('PRIVATE'));
});
test('stale stream snapshots after cancellation, another device or logout cannot rewrite the transcript',async t=>{
  let rows=[turn(1,{status:'running',completedAt:null})];
  let wait;
  const {client,session}=fixture(t,async action=>{
    if(action==='getConversation')return detail;
    if(action==='cancel'){
      rows=[turn(1,{status:'canceled'})];
      return null;
    }
    const data=page(rows);
    if(wait)await wait;
    return data;
  });
  const view=client.thread('chat');
  const read=watch(t,view);
  await flush();
  const pending=Promise.withResolvers();
  wait=pending.promise;
  const earlier=view.refresh();
  await flush();
  wait=null;
  await client.write('cancel',{conversationId:'chat'});
  await flush();
  pending.resolve();
  await earlier;
  assert.equal(read().results[0].status,'canceled');
  assert.equal(read().conversation.activeRun,null);
  const stale=Promise.withResolvers();
  rows=[turn(2),...rows];
  wait=stale.promise;
  const other=view.refresh();
  await flush();
  session.close();
  stale.resolve();
  await other;
  assert.deepEqual(read().results,[]);
});
test('a fresh page boundary preserves older history, drops deleted data and prevents cross-session reads',async t=>{
  let rows=Array.from({length:25},(_,i)=>turn(25-i));
  let removed=false;
  const {client,session,switchUser}=fixture(t,(action,args)=>{
    if(action==='listConversations')return page(removed ? [] : [summary]);
    if(removed)return Response.json({code:'NOT_FOUND'},{status:404});
    if(action==='getConversation')return detail;
    const offset=Number(args.cursor??0);
    const end=offset+args.limit;
    return page(rows.slice(offset,end),end<rows.length?String(end):'');
  });
  const view=client.thread('chat');
  const read=watch(t,view);
  const list=watch(t,client.directory);
  await flush();
  assert.equal(read().results.length,20);
  view.loadMore();
  await flush();
  assert.deepEqual(read().results,rows);
  rows=[turn(26),...rows];
  await view.refresh();
  assert.deepEqual(read().results,rows);
  removed=true;
  await view.refresh();
  assert.equal(read().conversation,null);
  assert.deepEqual(read().results,[]);
  assert.deepEqual(list().results,[]);
  switchUser();
  await client.directory.refresh();
  assert.ok(session.signal.aborted);
});
test('untrusted errors and off-origin citations cannot be rendered',async t=>{
  const {client}=fixture(t,action=>{
    if(action==='getConversation')return detail;
    if(action==='sendMessage')return Response.json({code:'BUSY',message:'PRIVATE'},{status:409});
    return page([turn(1,{sources:[{id:'1',title:'invalid',url:'https://outside.invalid',sourceKind:'author'}]})]);
  });
  const read=watch(t,client.thread('chat'));
  await flush();
  assert.equal(read().results.length,0);
  await assert.rejects(client.write('sendMessage',{conversationId:'chat',requestId:randomUUID(),prompt:'x'}),
    e=>e.message==='BUSY' && !e.data.message.includes('PRIVATE'));
});
