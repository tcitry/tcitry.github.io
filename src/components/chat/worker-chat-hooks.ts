import {useContext, useMemo, useSyncExternalStore} from 'react';
import {SocialContext} from '../social/worker-social-hooks';
import {createChatClient, type Session, type Turn, type Writes} from './worker-chat';

export {ChatError} from './worker-chat';
export {normalizeAskText} from '../../../worker/chat/quote';
export type Id<_Table> = string;

export const api = {assistant:{
  getConversation:'getConversation',listConversations:'listConversations',listThreadMessages:'listThreadMessages',
  getRunStates:'getRunStates',createConversation:'createConversation',sendMessage:'sendMessage',
  cancel:'cancel',deleteConversation:'deleteConversation',
}} as const;

export type UIMessage = {
  id:string; key:string; role:'user'|'assistant'; text:string; parts:{type:'text'; text:string}[];
  order:number; stepOrder:number; status:'streaming'|'success'; _creationTime:number;
};
function messages(row:Turn) {
  function item(role:UIMessage['role'],text:string,stepOrder:number):UIMessage {
    const key=row.id+':'+role;
    const streaming=role==='assistant' && (row.status==='running' || row.status==='queued');
    return {id:key,key,role,text,parts:[{type:'text',text}],order:row.order,stepOrder,
      status:streaming?'streaming':'success',_creationTime:row.createdAt};
  }
  const parts=[item('user',row.prompt,0)];
  if (row.answer || (row.sources.length && ['completed','canceled','failed'].includes(row.status)))
    parts.push(item('assistant',row.answer,1));
  return parts;
}

type Client = ReturnType<typeof createChatClient>;
const clients = new WeakMap<Session,Client>();
function useChat() {
  const session=useContext(SocialContext)?.session;
  if (!session || session.signal.aborted) throw Error('UNAUTHENTICATED');
  if (!clients.has(session)) clients.set(session,createChatClient(session));
  return clients.get(session)!;
}

const noop = ()=>{};
const none = ()=>noop;
const idle = ()=>undefined;
type Thread = ReturnType<Client['thread']>;
type Detail = ReturnType<Thread['getSnapshot']>['conversation'];
const byOrder=new WeakMap<Turn[],Map<number,Turn>>();
function useThread(conversationId?:string) {
  const client=useChat();
  const view=conversationId ? client.thread(conversationId) : null;
  const state=useSyncExternalStore(view?.subscribe ?? none,view?.getSnapshot ?? idle,idle);
  if (state?.failed) throw Error('QUERY_UNAVAILABLE');
  return {state,loadMore:view?.loadMore ?? noop};
}

export function usePaginatedQuery(_name:'listConversations', _args:object, _options:{initialNumItems:number}) {
  const {directory}=useChat();
  const state=useSyncExternalStore(directory.subscribe,directory.getSnapshot,directory.getSnapshot);
  if (state.failed) throw Error('QUERY_UNAVAILABLE');
  return {...state,loadMore:directory.loadMore};
}

export function useQuery(name:'getConversation', input:{conversationId:string}|'skip'):Detail;
export function useQuery(name:'getRunStates', input:{conversationId:string;orders:number[]}):Turn[];
export function useQuery(name:'getConversation'|'getRunStates', input:{conversationId:string;orders?:number[]}|'skip') {
  const {state}=useThread(input==='skip' ? undefined : input.conversationId);
  if (name==='getConversation') return state?.conversation;
  if (!state || input==='skip') return [];
  if (!byOrder.has(state.results)) byOrder.set(state.results,new Map(state.results.map(row=>[row.order,row])));
  const runs=byOrder.get(state.results)!;
  return input.orders?.flatMap(order=>runs.get(order) ?? []) ?? [];
}

export function useUIMessages(_name:'listThreadMessages', input:{conversationId:string;threadId:string},
  _options:{initialNumItems:number;stream:boolean}) {
  const {state,loadMore}=useThread(input.conversationId);
  const results=useMemo(()=>state?.results.flatMap(messages) ?? [],[state?.results]);
  return {results,loadMore:(_count:number)=>loadMore(),status:state?.status ?? 'LoadingFirstPage'};
}

export function useMutation<K extends keyof Writes>(action:K) {
  const client=useChat();
  return useMemo(()=>(...args:Writes[K] extends undefined ? [] : [Writes[K]])=>
    client.write(action,args[0] as Writes[K]) as Promise<K extends 'createConversation'|'sendMessage' ? string : null>,
    [client,action]);
}
