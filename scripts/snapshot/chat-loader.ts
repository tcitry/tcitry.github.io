// Offline-only Worker. No route to the loader in the site or API bundle.
// A page is an atomic append, never an upsert into an existing conversation.
import { ChatSession as Session } from '../../worker/chat/session';
import { Transcript, type Header } from '../../worker/chat/transcript';
import { active, type Stored } from '../../worker/chat/turn';

function check(ok:unknown): asserts ok {
  if(!ok) throw Error('CHAT_IMPORT_MISMATCH');
}
export class ChatSession extends Session {
  private journal=new Transcript(this.ctx.storage);

  private guard(expected:Header) {
    check(this.ctx.id.equals(this.env.CHAT.idFromName(expected.id)));
    const h=this.journal.header();
    check(h && !h.deleted && h.version===0 && h.published===0 && h.manifest &&
      h.manifest===expected.manifest && h.id===expected.id && h.owner===expected.owner &&
      h.threadId===expected.threadId && h.title===expected.title && h.updatedAt===expected.updatedAt);
    return h;
  }

  async stage(header:Header,after:number,page:Stored[]) {
    this.ctx.storage.transactionSync(()=>{
      if(!this.journal.header()) {
        check(!header.ready && after===-1 && !this.journal.last());
        this.journal.putHeader(header);
      }
      const h=this.guard(header);
      check(page.length<=12);
      let cursor=after;
      for(const t of page) {
        check(!active(t) && t.owner===h.owner && t.order>cursor && Number.isSafeInteger(t.order));
        const old=this.journal.byRequest(t.requestId);
        if(!old) {
          check(!h.ready && (this.journal.last()?.order??-1)===cursor);
          this.journal.insert(t);
        } else check(old.id===t.id && old.order===t.order);
        cursor=t.order;
      }
    });
  }

  async inspectTranscript(expected:Header,before:number) {
    const header=this.guard(expected);
    const sql=this.ctx.storage.sql;
    const total=before===Number.MAX_SAFE_INTEGER
      ? sql.exec<{n:number}>('SELECT count(*) n FROM blog_turns').one().n : undefined;
    const rows=sql.exec<{seq:number;run:string;request:string;data:string}>(
      'SELECT seq,run,request,data FROM blog_turns WHERE seq<? ORDER BY seq DESC LIMIT 12',before)
      .toArray().map(({seq,run,request,data})=>({seq,run,request,turn:JSON.parse(data)}));
    return {header,rows,total,object:this.ctx.id.toString()};
  }
  async sealTranscript(expected:Header) {
    const h=this.guard(expected);
    if(!h.ready) this.journal.putHeader({...h,ready:true});
  }
}
export default {fetch:()=>new Response(null,{status:404})};
