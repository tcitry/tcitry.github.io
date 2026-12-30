import { quoteAwareUserContent } from './quote';

export type Source = {id:string; title:string; url:string; sourceKind:'author'|'ai-assisted'};
export type Turn = {
  id:string; order:number; prompt:string; answer:string; quote:string|null;
  status:'queued'|'running'|'completed'|'canceled'|'failed';
  phase:'thinking'|'searching'|'writing'|null;
  error:string|null; sources:Source[]; toolCalls:number; createdAt:number; completedAt:number|null;
};

// Internal fields never cross the browser boundary. Imported rounds can
// have a different visible projection than the final text-only model step.
export type Stored = Turn & {
  owner:string; requestId:string; promptId:string; deadlineAt:number; progressAt:number;
  contextAnswer?:string|null; originalStreamId?:string;
};
export function visible(t:Stored):Turn {
  const {id,order,prompt,answer,quote,status,phase,error,sources,toolCalls,createdAt,completedAt}=t;
  return {id,order,prompt,answer,quote,status,phase,error,
    sources:sources.map(({id,title,url,sourceKind})=>({id,title,url,sourceKind})),toolCalls,createdAt,completedAt};
}

export const active = (t:Turn) => t.status==='queued' || t.status==='running';
export const expired = (t:Stored, now:number) => now>=t.deadlineAt || now-t.progressAt>=45000;

export function contextFor(recent:Stored[],owner:string) {
  const candidates=recent.slice(0,32).filter(t=>t.owner===owner && t.status==='completed').slice(0,4);
  let previousQuestion:string|null=null;
  const pairs:{role:'user'|'assistant';content:string}[][]=[];
  for(const t of candidates) {
    const answer=t.contextAnswer===undefined?t.answer:t.contextAnswer;
    if (!t.prompt.trim() || t.prompt.length>2000 || !answer?.trim() || answer.length>12000 || (t.quote?.length??0)>2000) continue;
    previousQuestion??=t.prompt;
    pairs.unshift([{role:'user',content:quoteAwareUserContent(t.quote??'',t.prompt)}, {role:'assistant',content:answer}]);
  }
  return {previousQuestion,history:pairs.flat()};
}
