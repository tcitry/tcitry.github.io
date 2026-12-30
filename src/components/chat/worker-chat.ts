import type {createWorkerSession} from '../auth/worker-session';
import type {ChatCitationSource} from './citation-links';
import type {Turn} from '../../../worker/chat/turn';

export type Session = ReturnType<typeof createWorkerSession>;
export type {Turn};
type Summary = {id:string; title:string; updatedAt:number};
type Detail = {id:string; title:string; threadId:string; activeRun:{id:string; promptOrder:number; status:string}|null};
type Scope = {conversationId:string};
export type Writes = {
  createConversation:undefined; sendMessage:Scope & {requestId:string; prompt:string; quote?:string};
  cancel:Scope; deleteConversation:Scope;
};
type Page<T> = {
  results:T[]; status:'LoadingFirstPage'|'LoadingMore'|'CanLoadMore'|'Exhausted';
  conversation?:Detail|null; failed?:boolean;
};

const errors = {
  BUSY:'当前回答仍在进行，可以等待或停止生成。',
  NOT_FOUND:'对话不存在或无权访问。',
  REQUEST_CONFLICT:'发送标识已用于其他问题，请重新发送。',
  INVALID_INPUT:'问题须为 1–2000 字。',
  RATE_LIMITED:'操作过于频繁，请稍后再试。',
  UNAVAILABLE:'暂时无法完成操作，请稍后重试。',
};
export class ChatError extends Error {
  readonly data:{message:string};
  constructor(cause:unknown) {
    const code = cause instanceof Error && Object.hasOwn(errors,cause.message) ? cause.message : 'UNAVAILABLE';
    super(code);
    this.data = {message:errors[code as keyof typeof errors]};
  }
}
function check(value:unknown): asserts value {
  if (!value) throw Error('INVALID_RESPONSE');
}
function object(value:unknown):value is Record<string,unknown> {
  return !!value && typeof value==='object' && !Array.isArray(value);
}
function id(value:unknown):value is string {
  return typeof value==='string' && /^[a-zA-Z0-9_-]{1,256}$/.test(value);
}
function time(value:unknown):value is number {
  return typeof value==='number' && Number.isFinite(value) && Math.abs(value)<=8.64e15;
}
function source(value:unknown): ChatCitationSource {
  check(object(value) && typeof value.id==='string' && /^[1-9]\d*$/.test(value.id)
    && typeof value.title==='string' && typeof value.url==='string'
    && (value.sourceKind==='author' || value.sourceKind==='ai-assisted'));
  const link = new URL(value.url);
  check(link.origin==='https://yindongliang.com' && !link.username && !link.password && !link.search);
  return {id:value.id,title:value.title,url:value.url,sourceKind:value.sourceKind};
}
function summary(value:unknown):Summary {
  check(object(value) && id(value.id) && typeof value.title==='string' && time(value.updatedAt));
  return {id:value.id,title:value.title,updatedAt:value.updatedAt};
}
// Reconstruct only the public turn projection. Never render provider payloads,
// reasoning, internal tool events or raw exception messages.
function turn(value:unknown):Turn {
  check(object(value) && id(value.id) && typeof value.order==='number' && Number.isSafeInteger(value.order)
    && value.order>=0 && typeof value.prompt==='string' && typeof value.answer==='string'
    && (value.quote===null || typeof value.quote==='string') && Array.isArray(value.sources) && value.sources.length<=5
    && typeof value.toolCalls==='number' && time(value.createdAt) && (value.completedAt===null || time(value.completedAt)));
  const {id:runId,order,prompt,answer,quote,status,phase,sources,toolCalls,createdAt,completedAt}=value;
  check(status==='queued' || status==='running' || status==='completed' || status==='failed' || status==='canceled');
  check(phase===null || phase==='thinking' || phase==='searching' || phase==='writing');
  const error=status!=='failed' || !value.error ? null
    : value.error==='回答已超时，请重新提问。' ? value.error : '回答暂时无法完成，请稍后重新提问。';
  return {id:runId,order,prompt,answer,quote,status,phase,sources:sources.map(source),toolCalls,createdAt,completedAt,error};
}

export function createChatClient(session:Session) {
  const threads = new Map<string,ReturnType<typeof resource<Turn>>>();
  const directory = resource(summary);
  let pendingCreate:string|undefined;
  session.onClose(()=>{
    directory.clear();
    for (const thread of threads.values()) thread.clear();
    threads.clear();
    pendingCreate=undefined;
  });

  function resource<T extends Summary|Turn>(parse:(value:unknown)=>T, conversationId?:string) {
    const initial:Page<T> = {results:[],status:'LoadingFirstPage'};
    const watchers = new Set<()=>void>();
    let current=initial;
    let active:AbortController|undefined;
    let timer:ReturnType<typeof setTimeout>|undefined;
    let cursor='';
    let failures=0;
    function publish(page:Page<T>) {
      current=page;
      watchers.forEach(listener=>listener());
    }
    function cancel() {
      clearTimeout(timer);
      active?.abort();
      active=undefined;
    }
    function clear() {
      cancel();
      cursor='';
      failures=0;
      publish(initial);
    }
    function forget(key:string) {
      cancel();
      if (conversationId) publish({...initial,conversation:null});
      else {
        publish({...current,results:current.results.filter(entry=>entry.id!==key)});
        refresh();
      }
    }
    function resume() {refresh();}
    function subscribe(listener:()=>void) {
      watchers.add(listener);
      if (watchers.size===1) {
        if (conversationId) threads.set(conversationId,view as ReturnType<typeof resource<Turn>>);
        globalThis.window?.addEventListener('online',resume);
        globalThis.window?.addEventListener('pageshow',resume);
        globalThis.document?.addEventListener('visibilitychange',resume);
        refresh();
      }
      return ()=>{
        watchers.delete(listener);
        if (watchers.size) return;
        globalThis.window?.removeEventListener('online',resume);
        globalThis.window?.removeEventListener('pageshow',resume);
        globalThis.document?.removeEventListener('visibilitychange',resume);
        clear();
        if (conversationId && threads.get(conversationId)===view) threads.delete(conversationId);
      };
    }

    async function refresh(more=false) {
      cancel();
      if (!watchers.size || session.signal.aborted || globalThis.document?.hidden) return;
      const request=active=new AbortController();
      const signal=AbortSignal.any([request.signal,AbortSignal.timeout(15_000)]);
      let delay=conversationId ? 5000 : 15000;
      try {
        let conversation=current.conversation;
        const running=conversation?.activeRun;
        if (conversationId && (!conversation || (!more && !running))) {
          const row=await session.assistant('getConversation',{conversationId},signal);
          check(object(row) && row.id===conversationId && typeof row.title==='string' && id(row.threadId));
          conversation={id:conversationId,threadId:row.threadId,title:row.title,activeRun:null};
        }
        // In a stream, poll just the head. On a shifted page boundary rebuild
        // the visible range from fresh cursors so there are no gaps or repeats.
        let after=more ? cursor : '';
        const results=more ? current.results.slice() : [];
        const seen=new Set(results.map(item=>item.id));
        if (more) publish({...current,status:'LoadingMore'});
        do {
          const next=await session.assistant(conversationId ? 'listThreadMessages' : 'listConversations',
            {...(conversationId ? {conversationId} : {}),limit:20,...(after ? {cursor:after} : {})},signal);
          check(object(next) && Array.isArray(next.page) && next.page.length<=20 && typeof next.isDone==='boolean'
            && typeof next.continueCursor==='string' && (next.isDone || (/^[a-zA-Z0-9_-]{1,560}$/.test(next.continueCursor)
              && next.continueCursor!==after && next.page.length)));
          const page:T[]=next.page.map(parse);
          for (const item of page) {
            check(!seen.has(item.id));
            seen.add(item.id);
            results.push(item);
          }
          after=next.isDone ? '' : next.continueCursor;
          if (!after || more) break;
          if (conversationId && page.length===results.length && current.results.length>page.length &&
              page.every((item,index)=>item.id===current.results[index].id)) {
            results.push(...current.results.slice(page.length));
            after=cursor;
            break;
          }
        } while(results.length<current.results.length);
        signal.throwIfAborted();
        if (conversation) {
          const head=results[0] as Turn|undefined;
          const busy=head?.status==='queued'||head?.status==='running';
          conversation={...conversation,activeRun:busy ? {id:head.id,promptOrder:head.order,status:head.status} : null};
          if (busy) delay=300;
          if (running && !busy) directory.refresh();
        }
        cursor=after;
        failures=0;
        publish({results,conversation,status:cursor?'CanLoadMore':'Exhausted'});
      } catch (error) {
        if (active!==request || session.signal.aborted) return;
        if (conversationId && error instanceof Error && error.message==='NOT_FOUND') {
          directory.forget(conversationId);
          forget(conversationId);
          return;
        }
        // Keep a confirmed transcript on network loss. The session owner
        // cancels requests and erases private data on logout or user change.
        delay=Math.min(15000,500*2**failures++);
        if (current===initial && failures>=4) publish({...initial,failed:true});
        else if (current.status==='LoadingMore') publish({...current,status:'CanLoadMore'});
      } finally {
        if (active===request && watchers.size && !session.signal.aborted) {
          active=undefined;
          timer=setTimeout(resume,delay);
        }
      }
    }
    const view={subscribe, getSnapshot:()=>current, refresh, clear, forget,
      loadMore:(_count=20)=>{if (current.status==='CanLoadMore') void refresh(true);}};
    return view;
  }

  function thread(key:string) {
    check(id(key));
    if (!threads.has(key)) threads.set(key,resource(turn,key));
    return threads.get(key)!;
  }
  async function write<K extends keyof Writes>(action:K,args:Writes[K]) {
    session.signal.throwIfAborted();
    const key=args?.conversationId;
    const createId=action==='createConversation' ? (pendingCreate ??= crypto.randomUUID()) : undefined;
    const input=args ?? {requestId:createId};
    try {
      const value=await session.assistant(action,input,AbortSignal.timeout(15000));
      if (action==='createConversation'||action==='sendMessage') check(id(value));
      else check(value===null);
      if (createId && pendingCreate===createId) pendingCreate=undefined;
      if (key && action==='deleteConversation') {
        directory.forget(key);
        threads.get(key)?.forget(key);
      }
      return value;
    } catch(error) {
      const failure=new ChatError(error);
      // The receipt may point to a conversation deleted after a lost reply.
      // Retire only this attempt's key, keeping ambiguous failures replayable.
      if (createId && pendingCreate===createId && (failure.message==='NOT_FOUND' || failure.message==='REQUEST_CONFLICT'))
        pendingCreate=undefined;
      throw failure;
    } finally {
      if (!session.signal.aborted && action!=='deleteConversation') {
        // A lost HTTP response may still have committed the request.
        if (key) threads.get(key)?.refresh();
        if (action!=='cancel') directory.refresh();
      }
    }
  }
  return {directory,thread,write};
}
