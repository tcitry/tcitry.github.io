import assert from 'node:assert/strict';
import test from 'node:test';
import { projectChat } from '../scripts/snapshot/chat-projection.mjs';
import { build } from 'esbuild';
import { historyData } from './fixtures/chat-history-data.mjs';

const bundle = await build({entryPoints:['worker/chat/turn.ts'],format:'esm',bundle:true,write:false});
const {contextFor,visible} = await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'));

const hidden = 'PRIVATE_HISTORY_TOOL_RESULT';
const issuer = 'https://issuer.test';
function fixture() {
  const { snapshot, expected, retry } = historyData(issuer);
  const rows = snapshot.entries.map(({key, body}) => {
    const [group,table] = JSON.parse(key);
    return {group,table,doc:JSON.parse(body)};
  });
  const row = id => rows.find(r => r.doc._id === id).doc;
  const add = (table,doc,group='agent') => rows.push({table,doc,group});
  const project = () => projectChat({entries:rows.map(({group,table,doc}) => ({
    key:JSON.stringify([group,table,doc._id]),body:JSON.stringify(doc),
  }))});
  return {row,rows,add,project,expected,retry};
}

test('visible messages, original IDs, quotes, citations and follow-up context survive unordered export', () => {
  const {project,expected,retry,rows} = fixture();
  const result = project();
  rows.reverse();
  assert.deepEqual(project(),result);
  const {threads,audit} = result;
  assert.equal(threads.length,2);
  const [long,other] = threads;
  assert.deepEqual(long.turns.map(turn=>turn.order),Array.from({length:26},(_,i)=>i+1));
  assert.deepEqual(other.turns.map(turn=>turn.order),[0,1]);
  const end = long.turns.at(-1);
  assert.equal(end.id,expected.runId);
  assert.equal(end.promptId,expected.promptId);
  assert.equal(end.requestId,retry.requestId);
  assert.equal(end.prompt,retry.prompt);
  assert.equal(end.answer,expected.answer);
  assert.equal(end.quote,retry.quote);
  assert.deepEqual(end.sources,[expected.source]);
  assert.deepEqual(contextFor([...long.turns].reverse(),long.owner).history,expected.context);
  assert.equal(audit.runs,28);
  assert.equal(audit.failed,1);
  assert.equal(audit.canceled,1);
  assert.equal(audit.visibleMessages,54);
  assert.ok(!JSON.stringify(result).includes(expected.hidden));
  assert.ok(Object.values(audit).every(Number.isSafeInteger));
});

test('the UI combines text across steps, the model uses only the last successful all-text step', () => {
  const {row,add,project} = fixture();
  row('call-E-26').message.content.unshift({type:'text',text:'公开前言\n'});
  row('answer-E-26').message.content = [{type:'text',text:'最终'},{type:'text',text:'结果'}];
  row('run-E-26').phase = 'writing';
  const extra = {...row('answer-E-26'),_id:'more',stepOrder:4,parentMessageId:'prompt-E-26',
    message:{role:'assistant',content:[{type:'reasoning',text:hidden},{type:'text',text:'。'}]}};
  add('messages',extra);
  const {threads} = project();
  const end = threads[0].turns.at(-1);
  assert.equal(end.answer,'公开前言\n最终结果。');
  assert.equal(end.phase,'writing');
  assert.equal(end.contextAnswer,'最终结果');
  assert.equal(visible(end).contextAnswer,undefined);
  assert.ok(!JSON.stringify(threads).includes(hidden));
  row('answer-E-26').message.content.push({type:'reasoning',text:hidden});
  assert.equal(project().threads[0].turns.at(-1).contextAnswer,null);
});

test('failed and canceled text remains visible, stale pending placeholders and errors stay private', () => {
  const {row,add,project} = fixture();
  row('run-E-23').error = hidden;
  for (const order of [23,25]) {
    const base = {...row('answer-E-22'),order,status:'failed',error:hidden};
    add('messages',{...base,_id:'partial'+order,text:'部分回答',message:{role:'assistant',content:order===23 ? [] : '部分回答'}});
    add('messages',{...base,_id:'pending'+order,stepOrder:2,status:'pending',message:undefined,text:hidden});
  }
  const result = project();
  assert.equal(result.audit.pendingMessages,2);
  for (const order of [23,25]) {
    const turn = result.threads[0].turns[order-1];
    assert.equal(turn.answer,'部分回答');
    assert.equal(turn.contextAnswer,null);
  }
  assert.ok(!JSON.stringify(result).includes(hidden));
  row('run-E-23').error = '回答已超时，请重新提问。';
  assert.equal(project().threads[0].turns[22].error,row('run-E-23').error);
});

test('only application conversations are published, all side tables and deleted remnants are audited', () => {
  const {row,add,project} = fixture();
  add('threads',{...row('thread-E'),_id:'removed',title:hidden});
  add('messages',{...row('prompt-E-1'),_id:'old',threadId:'removed',message:{role:'user',content:hidden}});
  add('memories',{_id:'memo',threadId:'thread-E',memory:hidden,embeddingId:'vec'});
  add('embeddings_128',{_id:'vec',threadId:'thread-E',table:'memories',vector:Array(128).fill(0)});
  add('apiKeys',{_id:'key',name:hidden});
  add('newTable',{_id:'unknown',value:hidden});
  add('newTable',{_id:'other',value:hidden},'otherGroup');
  add('_storage',{_id:'blob'},'root');
  add('files',{_id:'picture',storageId:'blob',filename:hidden});
  row('answer-E-1').fileIds = ['picture'];
  row('answer-E-1').message.content = [{type:'image',image:hidden},{type:'text',text:'公开'}];
  const result = project();
  for (const field of ['vectors','memories','apiKeys','files','orphanThreads','orphanMessages']) {
    assert.equal(result.audit[field],1,field);
  }
  assert.equal(result.audit.extraTables,2);
  assert.equal(result.audit.extraRows,2);
  assert.equal(result.threads.length,2);
  assert.ok(!JSON.stringify(result).includes(hidden));
  row('picture').storageId = 'absent';
  assert.throws(project,/CHAT_PROJECTION_/);
});

test('terminal streams are checked in cursor order and never duplicate persisted answers', () => {
  const {row,add,project} = fixture();
  const before = project().threads;
  add('streamingMessages',{_id:'stream',threadId:'thread-E',order:1,stepOrder:1,
    format:'UIMessageChunk',state:{kind:'finished'}});
  const part = (type,delta) => ({type,id:'t',delta});
  const text = row('answer-E-1').message.content;
  add('streamDeltas',{_id:'d2',streamId:'stream',start:2,end:4,
    parts:[part('text-delta',text.slice(2)),part('text-end')]});
  add('streamDeltas',{_id:'d1',streamId:'stream',start:0,end:2,
    parts:[part('text-start'),part('text-delta',text.slice(0,2))]});
  add('streamDeltas',{_id:'remnant',streamId:'deleted',start:0,end:1,parts:[part('text-delta',hidden)]});
  const {threads,audit} = project();
  assert.deepEqual(threads,before);
  assert.equal(audit.orphanDeltas,1);
  assert.equal(audit.streams,1);
  assert.equal(audit.deltas,3);
  assert.equal(audit.streamTextMatches,1);
  row('stream').state.kind = 'streaming';
  assert.throws(project,/CHAT_PROJECTION_/);
  row('stream').state.kind = 'finished';
  row('d2').start = 3;
  assert.throws(project,/CHAT_PROJECTION_/);
});

test('incomplete, conflicting or cross-owner rows fail closed without revealing snapshot text', () => {
  for (const change of [
    ({row})=>row('history-E').activeRunId='run-E-1',
    ({row})=>row('history-E').threadId='absent',
    ({row})=>row('thread-E').status='archived',
    ({row})=>row('thread-E').userId=hidden,
    ({row})=>row('run-E-1').owner=hidden,
    ({row})=>row('run-E-1').promptOrder=3,
    ({row})=>row('run-E-1').promptMessageId='prompt-F-1',
    ({row})=>row('run-E-1').requestId=row('run-E-2').requestId,
    ({row})=>row('run-E-1').status='running',
    ({row})=>row('run-E-1').status='unknown',
    ({row})=>row('run-E-26').sources[0].url='https://example.org/'+hidden,
    ({row})=>row('answer-E-1').userId=hidden,
    ({row})=>row('answer-E-1').parentMessageId='prompt-F-1',
    ({row})=>row('answer-E-1').order=88,
    ({row})=>row('answer-E-1').status='failed',
    ({row})=>row('answer-E-1').fileIds=['missing'],
    ({row})=>row('answer-E-1').embeddingId='missing',
    ({row})=>row('result-E-26').message.content[0].toolCallId=hidden,
    ({row})=>row('result-E-26').stepOrder=1,
    ({row,add})=>add('messages',row('prompt-E-1')),
    ({rows})=>rows.splice(rows.findIndex(r=>r.doc._id==='answer-E-1'),1),
  ]) {
    const input = fixture();
    change(input);
    assert.throws(input.project,/^Error: CHAT_PROJECTION_[A-Z_]+$/,String(change));
  }
  assert.throws(()=>projectChat({entries:[{key:hidden,body:hidden}]}),/^Error: CHAT_PROJECTION_[A-Z_]+$/);
});
