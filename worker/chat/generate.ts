import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { LanguageModelV4FunctionTool, LanguageModelV4Prompt, LanguageModelV4ToolCallPart } from '@ai-sdk/provider';
import { toolInstructions } from './instructions';
import { quoteAwareUserContent } from './quote';
import { PublicSearch, searchQuery } from './search';
import type { Source } from './turn';

type ChatEnv = Env & {
  AI_SEARCH_PUBLIC_URL?:string; CHAT_REFERENCES?:R2Bucket;
  CLOUDFLARE_ACCOUNT_ID?:string; CLOUDFLARE_API_TOKEN?:string;
  ASSISTANT_CHAT_GATEWAY?:string; ASSISTANT_CHAT_MODEL?:string;
};
type Generation = {
  prompt:string; quote:string; previousQuestion:string|null;
  history:{role:'user'|'assistant';content:string}[];
  signal:AbortSignal; deadlineAt:number;
};
type Hooks = {
  phase:(value:'thinking'|'searching'|'writing', toolCalls?:number)=>void;
  text:(delta:string)=>void;
  resetText?:()=>void;
  check:()=>void;
};

export const NO_SOURCES = '博客中暂未找到足够依据。可以换一个更具体的关键词，或先使用站内搜索查找文章。';
export const SAFE_ERROR = '回答暂时无法完成，请稍后重新提问。';
const MAX_TOOLS = 2;
const MIN_STEP_MS = 20_000;
const STALL_MS = 45_000;
const searchTool:LanguageModelV4FunctionTool = {
  type:'function', name:'search_blog',
  description:'检索本站已发布的博客文章与文档。仅当用户在问本站文章、作者观点或站点内容时调用。寒暄、关于助手自身的问题、与本站无关的通用知识，以及主题含糊的请求，都不要调用。输入检索词（不超过 200 字符），返回编号后的相关片段；回答时用「来源 N」引用编号。',
  inputSchema:{type:'object', properties:{query:{type:'string',maxLength:200}}, required:['query'], additionalProperties:false},
};

function modelFor(env:ChatEnv, check:()=>void) {
  const account=env.CLOUDFLARE_ACCOUNT_ID;
  const token=env.CLOUDFLARE_API_TOKEN;
  const gateway=env.ASSISTANT_CHAT_GATEWAY?.trim() || 'tcitry-blog-chat';
  const model=env.ASSISTANT_CHAT_MODEL?.trim() || '@cf/zai-org/glm-5.3';
  if (!account || !/^[a-f0-9]{32}$/.test(account) || !token || !/^[A-Za-z0-9_-]{20,200}$/.test(token)
    || !/^[a-z0-9-]{1,64}$/.test(gateway) || !/^@cf\/[a-z0-9._-]+\/[a-z0-9._-]+$/i.test(model)) throw Error(SAFE_ERROR);
  const baseURL='https://api.cloudflare.com/client/v4/accounts/'+account+'/ai/v1';
  const provider=createOpenAICompatible({
    name:'workers-ai',baseURL,
    headers:{authorization:'Bearer '+token,'cf-aig-gateway-id':gateway,'cf-aig-skip-cache':'true',
      'cf-aig-collect-log-payload':'false','cf-aig-max-attempts':'1'},
    async fetch(input,init) {
      check();
      const url=typeof input==='string' ? input : input instanceof URL ? input.href : input.url;
      if (url!==baseURL+'/chat/completions') throw Error(SAFE_ERROR);
      const options={...init,credentials:'omit',redirect:'error'} as const;
      const response=await fetch(url,options);
      if (!response.ok || response.redirected || !response.body ||
        !/^text\/event-stream(?:;|$)/i.test(response.headers.get('content-type') ?? '')) {
        void response.body?.cancel().catch(()=>{});
        throw Error(SAFE_ERROR);
      }
      return new Response(response.body,{headers:{'content-type':'text/event-stream'}});
    },
  });
  return provider(model);
}

// Hold partial tags across chunks. Hidden reasoning must never reach text(),
// including when the provider ends before closing its reasoning block.
function visibleText() {
  let pending='';
  let depth=0;
  return (text:string, flush=false)=>{
    pending+=text;
    let visible='';
    for (;;) {
      const match=/<\/?think>/i.exec(pending);
      if (!match) break;
      if (!depth) visible+=pending.slice(0,match.index);
      depth=match[0][1]==='/' ? Math.max(0,depth-1) : depth+1;
      pending=pending.slice(match.index+match[0].length);
    }
    const partial=/<\/?(?:t(?:h(?:i(?:n(?:k)?)?)?)?)?$/i.exec(pending);
    const length=flush ? pending.length : (partial?.index ?? pending.length);
    if (!depth) visible+=pending.slice(0,length);
    pending=pending.slice(length);
    return visible;
  };
}

// R2 reads cannot be aborted. An abandoned read must neither extend a tool's
// allowance nor deliver a late continuation after a stop or deadline.
function bounded<T>(work:PromiseLike<T>,signal:AbortSignal):Promise<T> {
  return new Promise<T>((resolve,reject)=>{
    const abort=()=>reject(Error(SAFE_ERROR));
    if (signal.aborted) abort();
    else signal.addEventListener('abort',abort,{once:true});
    void Promise.resolve(work).then(resolve,reject).finally(()=>signal.removeEventListener('abort',abort));
  });
}

export async function generate(env:ChatEnv, input:Generation, hooks:Hooks):Promise<{sources:Source[];noSources:boolean}> {
  const controller=new AbortController();
  const signal=controller.signal;
  const abort=()=>controller.abort(Error(SAFE_ERROR));
  const remaining=()=>input.deadlineAt-Date.now();
  const check=()=>{
    if (input.signal.aborted || signal.aborted || remaining()<=0) throw Error(SAFE_ERROR);
    hooks.check();
  };
  let stall:ReturnType<typeof setTimeout>|null=null;
  const progress=()=>{
    check();
    clearTimeout(stall);
    stall=setTimeout(abort,Math.min(STALL_MS,remaining()));
  };
  input.signal.addEventListener('abort',abort,{once:true});
  try {
    progress();
    const model=modelFor(env,check);
    const search=new PublicSearch(env.AI_SEARCH_PUBLIC_URL ?? '',env.CHAT_REFERENCES);
    const messages:LanguageModelV4Prompt=[{role:'system',content:toolInstructions()}];
    if (input.history.length>8 || input.history.length%2) throw Error(SAFE_ERROR);
    for (const [i,message] of input.history.entries()) {
      if (message.role!==(i%2?'assistant':'user') || !message.content.trim() ||
        message.content.length>(i%2?12_000:4200)) throw Error(SAFE_ERROR);
      messages.push({role:message.role,content:[{type:'text',text:message.content}]});
    }
    messages.push({role:'user',content:[{type:'text',text:quoteAwareUserContent(input.quote,input.prompt)}]});
    let toolCount=0;
    let toolMs=0;
    let currentPhase:string|undefined;
    const phase=(status:'thinking'|'searching'|'writing')=>{
      progress();
      if (status!==currentPhase) hooks.phase(status,toolCount);
      currentPhase=status;
    };
    const execute=async (call:LanguageModelV4ToolCallPart)=>{
      toolCount++;
      phase('searching');
      const query=searchQuery(call.input,input.history);
      if (!query) return {ok:false,reason:'invalid_query'};
      const ms=Math.min(10_000,18_000-toolMs,remaining()-MIN_STEP_MS);
      if (ms<=0) return {ok:false,reason:'unavailable'};
      const step=new AbortController();
      const stop=()=>step.abort();
      const start=Date.now();
      const timer=setTimeout(stop,ms);
      signal.addEventListener('abort',stop,{once:true});
      try {
        const results=await bounded(search.retrieve(query,step.signal),step.signal);
        check();
        return results.length ? {ok:true,results} : {ok:false,reason:'no_matches'};
      } catch {
        check();
        return {ok:false,reason:'unavailable'};
      } finally {
        toolMs+=Date.now()-start;
        signal.removeEventListener('abort',stop);
        clearTimeout(timer);
      }
    };
    const empty=()=>{
      phase('writing');
      hooks.text(NO_SOURCES);
      return {sources:[],noSources:true};
    };
    phase('thinking');

    // Run one provider stream at a time. All calls in a step are checked
    // before executing any, then serialized against a single search budget.
    for (let step=0;step<=MAX_TOOLS;step++) {
      check();
      if (remaining()<MIN_STEP_MS) return empty();
      const result=await bounded(model.doStream({
        prompt:messages, maxOutputTokens:2048, temperature:0.3, abortSignal:signal,
        providerOptions:{'workers-ai':{reasoningEffort:'low'}},
        tools:[searchTool], toolChoice:{type:toolCount<MAX_TOOLS?'auto':'none'},
      }),signal);
      const reader=result.stream.getReader();
      const sizes=new Map<string,number>();
      const calls:LanguageModelV4ToolCallPart[]=[];
      const visible=visibleText();
      let answer='';
      let finish:string|undefined;
      const write=(delta:string)=>{
        if (!delta || sizes.size) return;
        if (answer.length+delta.length>12_000) throw Error(SAFE_ERROR);
        if (!answer) phase('writing');
        else progress();
        answer+=delta;
        hooks.text(delta);
      };
      try {
        for (;;) {
          const {value:part,done}=await bounded(reader.read(),signal);
          check();
          if (done) break;
          switch (part.type) {
            case 'error':
            case 'tool-result':
            case 'tool-approval-request':
              throw Error(SAFE_ERROR);
            case 'tool-input-start':
              if (part.toolName!==searchTool.name || !part.id || part.id.length>200 || sizes.has(part.id)
                || toolCount+sizes.size>=MAX_TOOLS) throw Error(SAFE_ERROR);
              // Some models stream a preamble before requesting a tool.
              // Keep only the final text step for later turns and citations.
              if (answer) {
                if (!hooks.resetText) throw Error(SAFE_ERROR);
                hooks.resetText();
                answer='';
              }
              sizes.set(part.id,0);
              progress();
              break;
            case 'tool-input-delta': {
              const bytes=(sizes.get(part.id) ?? Infinity)+new TextEncoder().encode(part.delta).length;
              if (bytes>2048) throw Error(SAFE_ERROR);
              sizes.set(part.id,bytes);
              break;
            }
            case 'tool-call':
              if (part.toolName!==searchTool.name || part.providerExecuted || !sizes.has(part.toolCallId)
                || calls.some(call=>call.toolCallId===part.toolCallId) || new TextEncoder().encode(part.input).length>2048)
                throw Error(SAFE_ERROR);
              calls.push({type:'tool-call',toolName:searchTool.name,toolCallId:part.toolCallId,input:JSON.parse(part.input)});
              break;
            case 'text-delta':
              write(visible(part.delta));
              break;
            case 'finish':
              finish=part.finishReason.unified;
              break;
            // Raw chunks, reasoning, provider metadata, media and remote
            // citations are never passed to the Agent or the next prompt.
          }
        }
      } finally {
        if (!finish) void reader.cancel().catch(()=>{});
        reader.releaseLock();
      }
      if (finish==='stop' && !sizes.size) {
        write(visible('',true));
        if (answer.trim()) return {sources:search.cited(answer),noSources:false};
        if (toolCount) return empty();
      }
      if (finish!=='tool-calls' || !calls.length || sizes.size!==calls.length) throw Error(SAFE_ERROR);
      messages.push({role:'assistant',content:calls});
      for (const call of calls) {
        const output=await execute(call);
        phase('writing');
        messages.push({role:'tool',content:[{type:'tool-result',toolName:searchTool.name,toolCallId:call.toolCallId,
          output:{type:'text',value:JSON.stringify(output)}}]});
      }
    }
    throw Error(SAFE_ERROR);
  } catch {
    abort();
    throw Error(SAFE_ERROR);
  } finally {
    input.signal.removeEventListener('abort',abort);
    clearTimeout(stall);
  }
}
