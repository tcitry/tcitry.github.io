import assert from 'node:assert/strict';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';

const bundle=await build({
  stdin:{resolveDir:fileURLToPath(new URL('../',import.meta.url)),contents:"export * from './worker/chat/generate';"},
  define:{fetch:'globalThis.chatFixtureFetch'},
  bundle:true,write:false,platform:'browser',format:'esm',metafile:true,
});
assert.ok(!Object.keys(bundle.metafile.inputs).some(file=>/convex/i.test(file)));
const {generate,NO_SOURCES,SAFE_ERROR}=await import('data:text/javascript;base64,'+
  Buffer.from(bundle.outputFiles[0].contents).toString('base64'));

const refs=Array.from({length:7},(_,n)=>{
  const id=String(n).repeat(64);
  return {id,key:'tcitry-blog/articles/'+id+'.md',hash:'b'.repeat(64),title:n===0?'D1 与 Workers':'article '+n,
    url:'https://yindongliang.com/docs/example-'+n+'/',sourceKind:n===1?'ai-assisted':'author'};
});
const match=(n,text,metadata={})=>{
  const ref=refs[n];
  return {score:0.9,text,item:{key:ref.key,metadata:{content_hash:ref.hash,canonical_url:ref.url,
    source_kind:ref.sourceKind,...metadata}}};
};
const sse=frames=>new Response(frames.map(frame=>'data: '+JSON.stringify(frame)+'\n\n').join('')+'data: [DONE]\n\n',
  {headers:{'content-type':'text/event-stream'}});
const chunk=(delta,finish_reason=null)=>({id:'wai',object:'chat.completion.chunk',created:1,model:'mock',
  choices:[{index:0,delta,finish_reason}]});
const text=(...parts)=>sse([...parts.map(content=>chunk({content})),chunk({},'stop')]);
const tool=(query,name='search_blog',index=0)=>({index,id:'call_'+index,type:'function',
  function:{name,arguments:JSON.stringify(typeof query==='string'?{query}:query)}});
const request=(...calls)=>sse([chunk({role:'assistant',tool_calls:calls}),chunk({},'tool_calls')]);
const hits=(...chunks)=>Response.json({success:true,result:{chunks}});
const safe=promise=>assert.rejects(promise,error=>error.message===SAFE_ERROR);
const modelURL='https://api.cloudflare.com/client/v4/accounts/'+'f'.repeat(32)+'/ai/v1/chat/completions';
const searchURL='https://fixture.search.ai.cloudflare.com/search';
const turn=()=>new Promise(resolve=>setImmediate(resolve));

function fixture(t,responses) {
  const calls=[],phases=[],deltas=[],loads=[];
  const controller=new AbortController();
  const env={
    CLOUDFLARE_ACCOUNT_ID:'f'.repeat(32),CLOUDFLARE_API_TOKEN:'fixture-token-for-chat-only',
    AI_SEARCH_PUBLIC_URL:searchURL,CHAT_REFERENCES:{get:async key=>{
      loads.push(key);
      return {size:4000,json:async()=>({version:1,documents:refs})};
    }},
  };
  const input={prompt:'问题示例',quote:'',previousQuestion:null,history:[],signal:controller.signal,deadlineAt:Date.now()+120_000};
  const hooks={phase:(value,count)=>phases.push([value,count]),check:()=>{},text:part=>deltas.push(part)};
  globalThis.chatFixtureFetch=(url,init)=>{
    calls.push({url,body:JSON.parse(init.body),headers:new Headers(init.headers),redirect:init.redirect,signal:init.signal});
    const response=responses.shift();
    if (!response) throw Error('unexpected request');
    return typeof response==='function'?response():response;
  };
  t.after(()=>{delete globalThis.chatFixtureFetch;});
  return {calls,phases,deltas,loads,env,input,hooks,controller,run:()=>generate(env,input,hooks)};
}

test('direct response and quoted follow-up retain the gateway, user context and only visible streamed deltas',async t=>{
  const f=fixture(t,[sse([chunk({reasoning_content:'secret'}),chunk({content:'想<th'}),chunk({content:'ink>private'}),
    chunk({content:'</th'}),chunk({content:'ink>法'}),chunk({content:'<think>unclosed'},'stop')])]);
  f.input.quote='选中的引文';
  f.input.history=[{role:'user',content:'历史问题'},{role:'assistant',content:'历史回答'}];
  assert.deepEqual(await f.run(),{sources:[],noSources:false});
  assert.deepEqual(f.deltas,['想','法']);
  assert.deepEqual(f.phases,[['thinking',0],['writing',0]]);
  assert.deepEqual(f.loads,[]);
  assert.equal(f.calls.length,1);
  const {body,url,headers,redirect}=f.calls[0];
  assert.equal(url,modelURL);
  assert.equal(redirect,'error');
  assert.equal(headers.get('cf-aig-gateway-id'),'tcitry-blog-chat');
  assert.equal(headers.get('cf-aig-collect-log-payload'),'false');
  assert.equal(headers.get('cf-aig-skip-cache'),'true');
  assert.equal(headers.get('authorization'),'Bearer '+f.env.CLOUDFLARE_API_TOKEN);
  assert.equal(body.max_tokens,2048);
  assert.equal(body.tool_choice,'auto');
  assert.equal(body.reasoning_effort,'low');
  assert.equal(body.tools.length,1);
  assert.match(body.messages[0].content,/不要默认先检索/);
  assert.deepEqual(body.messages.slice(1,3),f.input.history);
  assert.match(body.messages.at(-1).content,/「原文」\n选中的引文\n\n「问题」\n问题示例/);
});

test('only manifest-verified hits reach model, and only cited articles reach client',async t=>{
  const f=fixture(t,[request(tool('它呢')),hits(match(0,'unused'),match(1,'approved'),
    match(2,'bad-hash',{content_hash:'c'.repeat(64)}),match(3,'bad-url',{canonical_url:'https://invalid.example/'}),
    match(4,'bad-kind',{source_kind:'ai-assisted'}),{...match(5,'low-score'),score:0.1},
    {...match(6,'archived'),item:{key:'archive/private'}}),text('引用','[来源 2]')]);
  f.input.history=[{role:'user',content:'文章提到 D1'},{role:'assistant',content:'D1 与 Workers'}];
  const result=await f.run();
  assert.deepEqual(result,{noSources:false,sources:[{id:'2',title:refs[1].title,url:refs[1].url,sourceKind:'ai-assisted'}]});
  assert.deepEqual(f.loads,['references.json']);
  assert.deepEqual(f.deltas,['引用','[来源 2]']);
  assert.ok(f.phases.some(([value,n])=>value==='searching'&&n===1));
  assert.deepEqual(f.calls.map(c=>c.url),[modelURL,searchURL,modelURL]);
  const search=f.calls[1];
  assert.equal(search.redirect,'error');
  assert.equal(search.headers.has('authorization'),false);
  assert.match(search.body.query,/D1.*它呢/);
  assert.equal(search.body.ai_search_options.query_rewrite.enabled,false);
  const output=f.calls[2].body.messages.at(-1);
  assert.equal(output.role,'tool');
  assert.match(output.content,/approved/);
  assert.doesNotMatch(output.content,/https?:|bad-|low-score|archived/);
});

test('only published topic names can expand a pronoun and an explicit short query stays unchanged',async t=>{
  const f=fixture(t,[request(tool('D1'),tool('它呢','search_blog',1)),hits(),hits(),text('无依据')]);
  f.input.history=[
    {role:'user',content:'D1 `reader@example.invalid` 19100123456 `MyPrivateProject`'},
    {role:'assistant',content:'workers https://private.invalid/private OtherPrivateTerm'},
  ];
  await f.run();
  const queries=f.calls.filter(call=>call.url===searchURL).map(call=>call.body.query);
  assert.deepEqual(queries,['D1','D1 Workers 它呢']);
});

test('private fields in a tool query never reach public search',async t=>{
  for (const query of ['reader@example.invalid','reader＠example.invalid','test%40example.invalid',
    '联系 19100123456','+1 (212) 555-0199','https://private.invalid/path','www.example.invalid',
    'Authorization: Bearer demo','api_key=fixture','sk-fixture','a'.repeat(32)]) {
    const f=fixture(t,[request(tool(query)),text('请换个关键词。')]);
    await f.run();
    assert.deepEqual(f.loads,[]);
    assert.deepEqual(f.calls.map(call=>call.url),[modelURL,modelURL]);
    assert.match(f.calls.at(-1).body.messages.at(-1).content,/invalid_query/);
  }
});

test('two serialized searches share one source list, 14k budget, and force a text step',async t=>{
  const f=fixture(t,[request(tool('first')),hits(match(0,'a'.repeat(4500)),match(1,'b'.repeat(4000))),
    request(tool('narrowed')),hits(match(0,'a'.repeat(4000)),match(2,'c'.repeat(3000)),match(3,'d'),
      match(4,'e'.repeat(4000)),match(5,'f')),text('来源 3、[5]')]);
  const result=await f.run();
  assert.deepEqual(result.sources.map(s=>s.id),['3','5']);
  assert.deepEqual(f.calls.filter(c=>c.url===modelURL).map(c=>c.body.tool_choice),['auto','auto','none']);
  const snippets=f.calls.at(-1).body.messages.filter(m=>m.role==='tool').flatMap(m=>JSON.parse(m.content).results);
  assert.deepEqual(snippets.map(s=>s.source),[1,2,3,4,5]);
  assert.equal(snippets.reduce((n,s)=>n+s.text.length,0),14_000);
  assert.deepEqual(f.loads,['references.json']);
});

test('empty, duplicate, untrusted and failed searches are distinct and never persist weak hits',async t=>{
  for (const [response,reason] of [[hits(match(0,'wrong',{content_hash:'e'.repeat(64)})),'no_matches'],
    [new Response('private exception',{status:503}),'unavailable'],
    [new Response('oversized',{headers:{'content-length':String(1024*1024)}}),'unavailable']]) {
    const f=fixture(t,[request(tool('blog')),response,text('')]);
    assert.deepEqual(await f.run(),{noSources:true,sources:[]});
    assert.deepEqual(f.deltas,[NO_SOURCES]);
    assert.deepEqual(JSON.parse(f.calls.at(-1).body.messages.at(-1).content),{ok:false,reason});
  }
  const f=fixture(t,[request(tool('one'),tool('two','search_blog',1)),hits(match(0,'weak')),hits(match(0,'weak')),
    text('博客中暂未找到足够依据。[1]')]);
  assert.deepEqual((await f.run()).sources,[]);
  assert.match(f.calls.at(-1).body.messages.at(-1).content,/no_matches/);
  assert.equal(f.calls.at(-1).body.tool_choice,'none');
});

test('invalid queries and adversarial provider output cannot create an extra tool or expose raw data',async t=>{
  for (const query of [' ', 'x'.repeat(201), 'test\u0000', {query:'search',model:'override'}]) {
    const f=fixture(t,[request(tool(query)),text('请补充信息。')]);
    await f.run();
    assert.equal(f.calls.length,2);
    assert.match(f.calls.at(-1).body.messages.at(-1).content,/invalid_query/);
    assert.deepEqual(f.loads,[]);
  }
  for (const response of [request(tool('x','other')),request(tool('中'.repeat(800))),
    request(tool('x'),tool('y','search_blog',1),tool('z','search_blog',2)),
    sse([chunk({content:'cut short'})]),sse([chunk({content:'too long'},'length')]),
    text('x'.repeat(12_001)),text(''),sse([{error:{message:'private exception'}}]),
    new Response('private error',{status:502})]) {
    const f=fixture(t,[response]);
    await safe(f.run());
    assert.deepEqual(f.loads,[]);
    assert.doesNotMatch(JSON.stringify(f.deltas),/private/);
  }
  const f=fixture(t,[request(tool('one')),hits(),request(tool('two')),hits(),request(tool('three'))]);
  await safe(f.run());
  assert.equal(f.calls.length,5);
});

test('credentials, malformed endpoints and untrusted history are refused before fetch',async t=>{
  for (const env of [{CLOUDFLARE_API_TOKEN:''},{AI_SEARCH_PUBLIC_URL:'https://127.0.0.1/search'},
    {ASSISTANT_CHAT_MODEL:'../chat'},{ASSISTANT_CHAT_GATEWAY:'name#secret'}]) {
    const f=fixture(t,[]);
    Object.assign(f.env,env);
    await safe(f.run());
    assert.equal(f.calls.length,0);
  }
  const f=fixture(t,[]);
  f.input.history=[{role:'tool',content:'secret'},{role:'assistant',content:'text'}];
  await safe(f.run());
  assert.equal(f.calls.length,0);
});

test('cancel, late writes and an expired request are terminal even for non-cooperative streams',async t=>{
  const deferred=Promise.withResolvers();
  const f=fixture(t,[()=>deferred.promise]);
  const rejected=safe(f.run());
  await turn();
  f.controller.abort();
  await rejected;
  deferred.resolve(text('late'));
  await turn();
  assert.deepEqual(f.deltas,[]);
  const expired=fixture(t,[]);
  expired.input.deadlineAt=Date.now()-1;
  await safe(expired.run());
  assert.deepEqual(expired.calls,[]);
  const ended=fixture(t,[text('first','late')]);
  ended.hooks.check=()=>{if (ended.deltas.length) throw Error('stopped');};
  await safe(ended.run());
  assert.deepEqual(ended.deltas,['first']);
});

test('model stall is bounded at 45 seconds, separate from the absolute deadline',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1_000_000});
  for (const seconds of [45,30]) {
    const f=fixture(t,[()=>new Promise(()=>{})]);
    f.input.deadlineAt=Date.now()+(seconds===45?120:30)*1000;
    const rejected=safe(f.run());
    await turn();
    t.mock.timers.tick(seconds*1000-1);
    assert.equal(f.calls[0].signal.aborted,false);
    t.mock.timers.tick(1);
    await rejected;
    assert.equal(f.calls[0].signal.aborted,true);
  }
});

test('a tool preamble is not a historical answer, and fragmented tool calls execute exactly once',async t=>{
  const call=tool('契约测试');
  const args=call.function.arguments;
  call.function.arguments=args.slice(0,5);
  const f=fixture(t,[sse([chunk({content:'我会检索 [1]'}),chunk({tool_calls:[call]}),
    chunk({tool_calls:[{index:0,function:{arguments:args.slice(5)}}]}),chunk({},'tool_calls')]),
    hits(match(0,'unrelated'),match(1,'correct')),text('答案 [2]','<')]);
  let resets=0;
  f.hooks.resetText=()=>{resets++;f.deltas.length=0;};
  const result=await f.run();
  assert.equal(resets,1);
  assert.deepEqual(result.sources.map(s=>s.id),['2']);
  assert.equal(f.deltas.join(''),'答案 [2]<');
  assert.equal(f.calls.length,3);
  assert.doesNotMatch(JSON.stringify(f.calls.at(-1).body.messages),/我会检索/);
});

test('a missing, malformed or late R2 manifest never authorizes a hit',async t=>{
  for (const manifest of [null,{version:2,documents:refs},{version:1,documents:[refs[0],refs[0]]}]) {
    const f=fixture(t,[request(tool('query')),text('暂时无法检索')]);
    f.env.CHAT_REFERENCES.get=async()=>manifest?{json:async()=>manifest}:null;
    assert.deepEqual(await f.run(),{sources:[],noSources:false});
    assert.deepEqual(f.calls.map(c=>c.url),[modelURL,modelURL]);
    assert.match(f.calls.at(-1).body.messages.at(-1).content,/unavailable/);
  }
  const pending=Promise.withResolvers();
  const f=fixture(t,[request(tool('query'))]);
  f.env.CHAT_REFERENCES.get=()=>pending.promise;
  const rejected=safe(f.run());
  await turn();
  f.controller.abort();
  await rejected;
  pending.resolve({json:async()=>({version:1,documents:refs})});
  await turn();
  assert.equal(f.calls.length,1);
});

test('tool timeout is at most 10s, both calls share 18s even when requests hang',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1_000_000});
  const hung=()=>new Promise(()=>{});
  const f=fixture(t,[request(tool('one')),hung,request(tool('two')),hung,text('暂时无法检索。')]);
  const result=f.run();
  await turn();
  t.mock.timers.tick(9999);
  assert.equal(f.calls[1].signal.aborted,false);
  t.mock.timers.tick(1);
  await turn();
  assert.equal(f.calls[1].signal.aborted,true);
  t.mock.timers.tick(7999);
  assert.equal(f.calls[3].signal.aborted,false);
  t.mock.timers.tick(1);
  assert.deepEqual(await result,{sources:[],noSources:false});
  assert.equal(f.calls[3].signal.aborted,true);
  assert.equal(f.calls.length,5);
});
