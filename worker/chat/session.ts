import { AIChatAgent } from '@cloudflare/ai-chat';
import { checkBinding, chargeQuestion, publishDirectory, type Binding } from './catalog';
import { chatEnabled, chatReadsEnabled } from './enabled';
import { generate, SAFE_ERROR as failure } from './generate';
import { DEFAULT_QUOTE_QUESTION, normalizeAskText } from './quote';
import { Transcript, type TranscriptInput } from './transcript';
import { active, expired, contextFor, type Stored, type Source } from './turn';

type Detail={id:string;title:string;threadId:string;activeRun:null|{id:string;status:string;promptOrder:number}};
type Result={ok:true;data:Detail|ReturnType<Transcript['page']>|string|null}|{ok:false;code:string};
const allowedErrors=new Set(['NOT_FOUND','UNAUTHENTICATED','INVALID_INPUT','REQUEST_CONFLICT','RATE_LIMITED','BUSY']);

// The SDK owns the instance, SQLite lifetime, keep-alive and durable scheduler.
// Store a paginated projection rather than exposing the SDK history protocol.
// No chat HTTP, socket, client tools or state-sync endpoint is routed here.
export class ChatSession extends AIChatAgent<Env> {
  private logbook=new Transcript(this.ctx.storage);
  private flight?:{id:string;controller:AbortController};
  private admitting:Promise<unknown>=Promise.resolve();

  override async fetch() { return new Response(null,{status:404}); }

  async command(b:Binding,action:string,input:TranscriptInput):Promise<Result> {
    try {
      const deleting=action==='deleteConversation';
      const readOnly=action==='getConversation' || action==='listThreadMessages';
      const allowed=readOnly ? chatReadsEnabled(this.env) : chatEnabled(this.env);
      if (!allowed || b.id!==this.name || b.id!==input.conversationId ||
          !await checkBinding(this.env.DB,b,deleting)) throw Error('NOT_FOUND');
      if(!Number.isSafeInteger(b.expiresAt)||b.expiresAt<=Date.now()) throw Error('UNAUTHENTICATED');
      if(deleting && await checkBinding(this.env.DB,b)) throw Error('NOT_FOUND');
      this.logbook.bind(b,deleting);
      if (deleting) {
        this.logbook.clear(this.logbook.header()!);
        this.flight?.controller.abort();
        return {ok:true,data:null};
      }
      this.recover();
      if(action==='getConversation') {
        const {id,title,threadId}=this.logbook.header()!;
        const t=this.logbook.last();
        return {ok:true,data:{id,title,threadId,activeRun:t && active(t)?
          {id:t.id,status:t.status,promptOrder:t.order}:null}};
      }
      if(action==='listThreadMessages') return {ok:true,data:this.logbook.page(input)};
      if(action==='cancel') {
        const last=this.logbook.last();
        if(last && active(last)) this.end(last.id,'canceled');
        return {ok:true,data:null};
      }
      if(action!=='sendMessage') throw Error('INVALID_INPUT');
      // Serialize only admissions. Cancellation and reads do not wait on a
      // network request to the model or a previous token-bucket transaction.
      const task=this.admitting.then(()=>this.admit(b,input));
      this.admitting=task.catch(()=>{});
      return {ok:true,data:await task};
    } catch(error) {
      const code=error instanceof Error ? error.message : '';
      return {ok:false,code:allowedErrors.has(code)?code:'UNAVAILABLE'};
    }
  }

  private async admit(b:Binding,input:TranscriptInput) {
    const {requestId,prompt:question,quote=''}=input;
    if(!requestId || !/^[A-Za-z0-9_-]{16,100}$/.test(requestId) || typeof question!=='string' ||
       (!question && !quote) || (question && !normalizeAskText(question)) || (quote && !normalizeAskText(quote)))
      throw Error('INVALID_INPUT');
    this.logbook.bind(b,false);
    const prompt=question||DEFAULT_QUOTE_QUESTION;
    const previous=this.logbook.byRequest(requestId);
    if(previous) {
      if(previous.prompt!==prompt || (previous.quote??'')!==quote) throw Error('REQUEST_CONFLICT');
      return previous.id;
    }
    const last=this.logbook.last();
    if(last && active(last)) throw Error('BUSY');
    if(b.expiresAt<=Date.now()) throw Error('UNAUTHENTICATED');
    await chargeQuestion(this.env.DB,b,requestId);
    const id=crypto.randomUUID();
    // Arm before committing the intent. An orphan wake is harmless. If the
    // process dies after commit but before start the pending turn still runs.
    await this.scheduleEvery(5,'watchChat',id);
    const now=Date.now();
    if(b.expiresAt<=now) throw Error('UNAUTHENTICATED');
    this.logbook.accept({
      id,owner:b.owner,order:(last?.order??0)+1,requestId,promptId:crypto.randomUUID(),
      prompt,quote:quote||null,answer:'',status:'queued',phase:null,error:null,sources:[],toolCalls:0,
      createdAt:now,completedAt:null,progressAt:now,deadlineAt:now+120000,
    },(question||quote).replace(/\s+/g,' ').slice(0,80));
    this.ctx.waitUntil(this.project());
    this.ctx.waitUntil(this.startQueued(id));
    return id;
  }

  // Re-check on every read as well as the durable alarm. A started call that
  // lost its isolate is ambiguous. Retain its partial answer and never issue
  // another paid request for that run.
  private recover() {
    const t=this.logbook.last();
    if(!t || !active(t)) return;
    if(expired(t,Date.now()) || (t.status==='running' && this.flight?.id!==t.id)) this.end(t.id,'failed');
    else if(t.status==='queued') this.ctx.waitUntil(this.startQueued(t.id));
  }

  async watchChat(id:string,schedule:{id:string}) {
    const h=this.logbook.header();
    if(!h || h.deleted) { await this.cancelSchedule(schedule.id); return; }
    this.recover();
    await this.project();
    const t=this.logbook.last();
    const latest=this.logbook.header()!;
    if((!t || t.id!==id || !active(t)) && latest.published>=latest.version)
      await this.cancelSchedule(schedule.id);
  }

  private async project() {
    const h=this.logbook.header();
    if(!h || h.deleted || h.version<=h.published) return;
    try {
      await publishDirectory(this.env.DB,{...h,expiresAt:0},h.version);
      const current=this.logbook.header()!;
      if(!current.deleted && current.published<h.version) this.logbook.putHeader({...current,published:h.version});
    } catch { /* Outstanding versions remain durable until watchChat succeeds. */ }
  }

  private end(id:string,status:'completed'|'failed'|'canceled',sources:Source[]=[]) {
    if(!this.logbook.change(id,t=>{
      t.status=status;
      t.completedAt=Date.now();
      t.error=status==='failed'?failure:null;
      t.sources=sources;
    })) return;
    if(this.flight?.id===id) this.flight.controller.abort();
    this.ctx.waitUntil(this.project());
  }

  private async startQueued(id:string) {
    const t=this.logbook.last();
    if(!t || t.id!==id || t.status!=='queued') return;
    if(!chatEnabled(this.env)||expired(t,Date.now())) { this.end(id,'failed'); return; }
    const controller=new AbortController();
    this.flight={id,controller};
    this.logbook.change(id,r=>{r.status='running';r.phase='thinking';});
    let release:(()=>void)|undefined;
    let timer:ReturnType<typeof setTimeout>|null=null;
    let progress=t.progressAt;
    const check=()=>{
      const now=Date.now();
      if(controller.signal.aborted || this.flight?.id!==id || now>=t.deadlineAt || now-progress>=45000)
        throw Error('INACTIVE');
    };
    const arm=()=>{
      clearTimeout(timer);
      timer=setTimeout(()=>this.end(id,'failed'),Math.max(0,Math.min(t.deadlineAt,progress+45000)-Date.now()));
    };
    const update=(change:(r:Stored)=>void)=>{
      check();
      progress=Date.now();
      if(!this.logbook.change(id,r=>{change(r);r.progressAt=progress;})) throw Error('INACTIVE');
      arm();
    };
    try {
      arm();
      release=await this.keepAlive();
      const header=this.logbook.header()!;
      if(header.deleted || header.owner!==t.owner || !await checkBinding(this.env.DB,{...header,expiresAt:0}))
        throw Error('NOT_FOUND');
      check();
      const context=contextFor(this.logbook.prior(t.order,32),t.owner);
      const result=await generate(this.env,{...context,prompt:t.prompt,quote:t.quote??'',
        signal:controller.signal,deadlineAt:t.deadlineAt},{
        check,
        resetText:()=>update(r=>{r.answer='';}),
        phase:(value,calls)=>update(r=>{r.phase=value;if(calls!==undefined)r.toolCalls=calls;}),
        text:delta=>{
          if(delta)update(r=>{
            if(r.answer.length+delta.length>200000) throw Error('LIMIT');
            r.phase='writing';r.answer+=delta;
          });
        },
      });
      check();
      if(!this.logbook.last()?.answer.trim()) throw Error('EMPTY');
      this.end(id,'completed',result.noSources?[]:result.sources);
    } catch { this.end(id,'failed'); }
    finally {
      clearTimeout(timer);
      release?.();
      if(this.flight?.id===id) this.flight=undefined;
    }
  }
}
