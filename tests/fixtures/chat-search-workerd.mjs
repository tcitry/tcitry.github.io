// Run the real provider adapter and R2 binding in local workerd. Replace
// every outbound fetch at bundle time, including provider SDK transport.
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';

async function exercise(env,generate) {
  const id='a'.repeat(64);
  const ref={id,key:'tcitry-blog/articles/'+id+'.md',hash:'b'.repeat(64),
    url:'https://yindongliang.com/docs/demo/',title:'Demo',sourceKind:'author'};
  const object={version:1,documents:[ref]};
  await env.CHAT_REFERENCES.put('references.json',JSON.stringify(object));
  const account='f'.repeat(32);
  const token='synthetic-only-provider-credential';
  const endpoint='https://fixture.search.ai.cloudflare.com/search';
  const model='https://api.cloudflare.com/client/v4/accounts/'+account+'/ai/v1/chat/completions';
  const vars={...env,AI_SEARCH_PUBLIC_URL:endpoint,CLOUDFLARE_ACCOUNT_ID:account,CLOUDFLARE_API_TOKEN:token};
  const check=value=>{ if (!value) throw Error('chat fixture mismatch'); };
  const chunk=(delta,finish_reason=null)=>({id:'wai',object:'chat.completion.chunk',created:1,model:'wai',
    choices:[{delta,index:0,finish_reason}]});
  const sse=(...chunks)=>new Response(chunks.map(c=>'data: '+JSON.stringify(c)+'\n\n').join('')+'data: [DONE]\n\n',
    {headers:{'content-type':'text/event-stream'}});

  async function round(stale) {
    const requests=[],phases=[],deltas=[];
    globalThis.fixtureFetch=async (url,init)=>{
      const body=JSON.parse(init.body);
      const headers=new Headers(init.headers);
      check(init.redirect==='error');
      if (url===endpoint) {
        check(!headers.has('authorization') && body.query==='契约测试');
        requests.push('search');
        const item={key:ref.key,metadata:{content_hash:ref.hash,canonical_url:ref.url,source_kind:ref.sourceKind}};
        return Response.json({success:true,result:{chunks:[{score:0.8,text:'synthetic-only-snippet',item}]}});
      }
      check(url===model && headers.get('authorization')==='Bearer '+token);
      check(headers.get('cf-aig-gateway-id')==='tcitry-blog-chat' && headers.get('cf-aig-collect-log-payload')==='false');
      requests.push('model');
      if (requests.length===1) return sse(
        chunk({role:'assistant',reasoning_content:'synthetic-only-planning'}),
        chunk({tool_calls:[{index:0,id:'call_1',type:'function',function:{name:'search_blog',
          arguments:JSON.stringify({query:'契约测试'})}}]}),
        chunk({},'tool_calls'));
      const tool=body.messages.at(-1);
      check(tool.role==='tool' && !tool.content.includes(ref.url));
      const output=JSON.parse(tool.content);
      if (stale) {
        check(output.ok===false && output.reason==='no_matches');
        return sse(chunk({role:'assistant'},'stop'));
      }
      check(output.ok && output.results.length===1 && output.results[0].text==='synthetic-only-snippet');
      return sse(chunk({role:'assistant',content:'<thi'}),chunk({content:'nk>synthetic-only-reasoning</think>答复'}),
        chunk({content:' [1]'},'stop'));
    };
    const input={signal:new AbortController().signal,prompt:'synthetic-only-question',history:[],quote:'',
      previousQuestion:null,deadlineAt:Date.now()+120000};
    const result=await generate(vars,input,{phase:p=>phases.push(p),check:()=>{},text:d=>deltas.push(d)});
    check(requests.join(',')==='model,search,model');
    check(phases.join(',')==='thinking,searching,writing');
    check(!JSON.stringify({result,phases,deltas}).includes('synthetic-only'));
    if (stale) check(result.noSources && !result.sources.length && deltas.join('').includes('博客中暂未找到足够依据'));
    else check(!result.noSources && result.sources.length===1 && result.sources[0].url===ref.url && deltas.join('')==='答复 [1]');
    return requests.length;
  }
  const verified=await round(false);
  // The same hit must stop working when a new public manifest supersedes it.
  await env.CHAT_REFERENCES.put('references.json',JSON.stringify({version:1,documents:[{...ref,hash:'c'.repeat(64)}]}));
  const stale=await round(true);
  return {verified,stale};
}

const root=fileURLToPath(new URL('../../',import.meta.url));
const dir=await mkdtemp(join(tmpdir(),'local-chat-model-'));
Object.assign(process.env,{WRANGLER_SEND_METRICS:'false',CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV:'false',
  CI:'1',WRANGLER_LOG_PATH:join(dir,'local.log')});
let harness;
try {
  const {createTestHarness}=await import('wrangler');
  const name='local-chat-model';
  const configPath=join(dir,'wrangler.json');
  const contents="import {generate} from './worker/chat/generate'; export default {async fetch(_,env) {"+
    "const exercise="+exercise.toString()+";return Response.json(await exercise(env,generate));}}";
  const result=await build({stdin:{contents,resolveDir:root},define:{fetch:'globalThis.fixtureFetch'},bundle:true,
    format:'esm',metafile:true,platform:'browser',outfile:join(dir,'index.mjs')});
  assert.ok(!Object.keys(result.metafile.inputs).some(file=>/convex/i.test(file)));
  await writeFile(configPath,JSON.stringify({
    name,main:'index.mjs',compatibility_date:'2026-09-07',compatibility_flags:['nodejs_compat'],
    workers_dev:false,preview_urls:false,send_metrics:false,account_id:'local-only',
    r2_buckets:[{binding:'CHAT_REFERENCES',bucket_name:'test-references-only',remote:false}],
  }),{flag:'wx',mode:0o600});
  harness=createTestHarness({root:dir,workers:[{configPath}]});
  await harness.listen();
  const response=await harness.getWorker(name).fetch('/test');
  assert.equal(response.status,200);
  assert.deepEqual(await response.json(),{verified:3,stale:3});
  assert.ok(!JSON.stringify(harness.getLogs()).includes('synthetic-only'));
  console.log('Chat provider and R2 manifest passed locally, including stale source rejection and private output checks.');
} finally {
  await harness?.close();
  await rm(dir,{recursive:true,force:true,maxRetries:4});
}
