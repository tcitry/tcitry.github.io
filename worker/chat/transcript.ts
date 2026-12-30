import type { Binding } from './catalog';
import { active, visible, type Stored } from './turn';

export type Header = Omit<Binding,'expiresAt'> & {
  version:number; published:number; deleted:boolean; ready:boolean; manifest?:string;
};
export type TranscriptInput = {
  conversationId:string; requestId?:string; prompt?:string; quote?:string; limit?:number; cursor?:string|null;
};

export class Transcript {
  private sql:SqlStorage;
  constructor(private storage:DurableObjectStorage) {
    this.sql=storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS blog_meta (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS blog_turns (seq INTEGER PRIMARY KEY, run TEXT UNIQUE, request TEXT UNIQUE, data TEXT NOT NULL)');
  }
  header():Header|null {
    const value=this.sql.exec<{data:string}>('SELECT data FROM blog_meta WHERE id=1').toArray()[0];
    return value ? JSON.parse(value.data) : null;
  }
  putHeader(h:Header) {
    this.sql.exec('INSERT OR REPLACE INTO blog_meta VALUES (1,?)',JSON.stringify(h));
  }
  bind(b:Binding, deleting:boolean) {
    let h=this.header();
    if(!h) {
      if(!deleting && (b.manifest || b.version)) throw Error('UNAVAILABLE');
      const {id,owner,threadId,title,updatedAt}=b;
      h={id,owner,threadId,title,updatedAt,deleted:false,version:0,published:0,ready:true};
      this.putHeader(h);
    }
    if(h.id!==b.id || h.owner!==b.owner || h.threadId!==b.threadId ||
       (!deleting && (h.deleted || !h.ready || (h.manifest??null)!==(b.manifest??null) || h.version<(b.version??0))))
      throw Error('NOT_FOUND');
    return h;
  }
  clear(h:Header) {
    this.storage.transactionSync(()=>{
      this.sql.exec('DELETE FROM blog_turns');
      this.putHeader({...h,deleted:true,ready:false,title:''});
    });
  }
  private query(sql:string,...params:(string|number)[]):Stored[] {
    return this.sql.exec<{data:string}>(sql,...params).toArray().map(r=>JSON.parse(r.data));
  }
  last():Stored|undefined {
    return this.query('SELECT data FROM blog_turns ORDER BY seq DESC LIMIT 1')[0];
  }
  byRequest(id:string):Stored|undefined {
    return this.query('SELECT data FROM blog_turns WHERE request=?',id)[0];
  }
  prior(before:number,limit:number) {
    return this.query('SELECT data FROM blog_turns WHERE seq<? ORDER BY seq DESC LIMIT ?',before,limit);
  }
  page({conversationId,cursor,limit}:TranscriptInput) {
    const prefix=conversationId+'_';
    const before=cursor ? Number(cursor.slice(prefix.length)) : Number.MAX_SAFE_INTEGER;
    if(!limit || !Number.isInteger(limit) || limit<1 || limit>50 ||
       (cursor && (prefix+before!==cursor || !Number.isSafeInteger(before) || before<=0))) throw Error('INVALID_INPUT');
    const rows=this.prior(before,limit+1);
    const page=rows.slice(0,limit).map(visible);
    const isDone=rows.length<=limit;
    return {page,isDone,continueCursor:isDone?'':prefix+page[page.length-1].order};
  }
  insert(t:Stored) {
    this.sql.exec('INSERT INTO blog_turns VALUES(?,?,?,?)',t.order,t.id,t.requestId,JSON.stringify(t));
  }
  accept(t:Stored,title:string) {
    this.storage.transactionSync(()=>{
      const h=this.header()!;
      if(h.deleted || !h.ready) throw Error('NOT_FOUND');
      const last=this.last();
      if(last && active(last)) throw Error('BUSY');
      this.insert(t);
      this.putHeader({...h,title:h.title==='新对话'?title:h.title,updatedAt:t.createdAt,version:h.version+1});
    });
  }
  // All changes are synchronous. A late provider callback cannot replace a
  // terminal status, a newer run, or an erased transcript.
  change(id:string,change:(t:Stored)=>void) {
    return this.storage.transactionSync(()=>{
      const t=this.last();
      if(!t || t.id!==id || !active(t)) return false;
      change(t);
      this.sql.exec('UPDATE blog_turns SET data=? WHERE seq=?',JSON.stringify(t),t.order);
      if(!active(t)) {
        const h=this.header()!;
        this.putHeader({...h,updatedAt:t.completedAt!,version:h.version+1});
      }
      return true;
    });
  }
}
