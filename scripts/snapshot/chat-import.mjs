import {createHash} from 'node:crypto';
import {isDeepStrictEqual as equal} from 'node:util';
import {projectChat} from './chat-projection.mjs';
import {applicationTables,toApplicationRow} from './projection.mjs';

function check(ok) {
  if(!ok) throw Error('CHAT_RECONCILIATION_FAILED');
}
function sorted(value) {
  if(Array.isArray(value)) return value.map(sorted);
  if(value && typeof value==='object')
    return Object.fromEntries(Object.keys(value).sort().map(k=>[k,sorted(value[k])]));
  return value;
}
const digest=value=>createHash('sha256').update(JSON.stringify(sorted(value))).digest('hex');
const names=['assistantConversations','assistantRuns'];

// Keep the exact application rows alongside the portable transcript. These
// encrypted, per-thread records never go to a browser or the public Worker.
export function chatArchive(snapshot) {
  const {threads,audit}=projectChat(snapshot);
  const rows=Object.fromEntries(names.map(name=>[name,new Map()]));
  for(const {key,body} of snapshot.entries) {
    const [group,name,id]=JSON.parse(key);
    if(group==='root' && names.includes(name)) rows[name].set(id,toApplicationRow(name,JSON.parse(body)));
  }
  const records=threads.map(thread=>{
    const conversation=rows.assistantConversations.get(thread.id);
    const runs=thread.turns.map(t=>rows.assistantRuns.get(t.id));
    const data={thread,conversation,runs};
    return {manifest:digest(data),data};
  });
  const index=records.map(({manifest,data:{thread}})=>({
    id:thread.id,threadId:thread.threadId,turns:thread.turns.length,manifest,
  }));
  return {audit,archive:{version:1,records,index,checksum:digest(index)}};
}

function validate(archive,expected) {
  check(archive.version===1 && archive.checksum===expected && digest(archive.index)===expected);
  const ids=new Set(),threads=new Set(),runs=new Set(),prompts=new Set();
  check(archive.records.length===archive.index.length);
  for(const [i,{data,manifest}] of archive.records.entries()) {
    const {thread,conversation:c,runs:rows}=data;
    const {id,threadId,title,updatedAt,owner,turns}=thread;
    check(digest(data)===manifest && equal(archive.index[i],{id,threadId,turns:turns.length,manifest}));
    check(!ids.has(id) && !threads.has(threadId) && c.id===id && c.thread_id===threadId &&
      c.title===title && c.updated_at===updatedAt && c.owner===owner && c.active_run_id===null);
    ids.add(id);
    threads.add(threadId);
    check(turns.length===rows.length);
    const requests=new Set();
    let previous=-1;
    for(const [n,t] of turns.entries()) {
      const row=rows[n];
      check(!runs.has(t.id) && !requests.has(t.requestId) && !prompts.has(t.promptId) &&
        t.owner===owner && t.order>previous && t.order<Number.MAX_SAFE_INTEGER &&
        ['completed','failed','canceled'].includes(t.status) && t.status===row.status &&
        t.id===row.id && row.owner===owner && row.conversation_id===id && t.order===row.prompt_order &&
        t.requestId===row.request_id && t.promptId===row.prompt_message_id && t.quote===row.quote &&
        equal(t.sources,JSON.parse(row.sources)));
      requests.add(t.requestId);
      runs.add(t.id);
      prompts.add(t.promptId);
      previous=t.order;
    }
  }
}

async function identities(db,records,rebuild) {
  // Only source-verified bindings are portable. Never map by name/email, or
  // substitute the current development issuer for the archived issuer.
  const owners=new Set(records.map(r=>r.data.thread.owner));
  const issuers=new Set();
  for(const owner of owners) {
    if(/^github:user:[0-9]+$/.test(owner)) {
      const lookup=()=>db.prepare("SELECT category FROM legacy_identities WHERE owner=?").bind(owner).first('category');
      if(rebuild && !await lookup())
        await db.prepare("INSERT INTO legacy_identities VALUES(?,'github')").bind(owner).run();
      check(await lookup()==='github');
      continue;
    }
    const [issuer,subject]=owner.split('|');
    check(issuer.startsWith('https://') && URL.canParse(issuer) && new URL(issuer).origin===issuer &&
      subject && /^[A-Za-z0-9_-]+$/.test(subject) && owner===issuer+'|'+subject);
    issuers.add(issuer);
    check(issuers.size===1);
    const lookup=()=>db.prepare('SELECT owner FROM identity_map WHERE issuer=? AND subject=?')
      .bind(issuer,subject).first('owner');
    if(rebuild && !await lookup())
      await db.prepare("INSERT INTO identity_map VALUES(?,?,?,'import',0)").bind(issuer,subject,owner).run();
    check(await lookup()===owner);
  }
}

async function application(db,records,rebuild) {
  const stage=await db.prepare("SELECT stage FROM backend_environment WHERE id=1").first('stage');
  check(['dev','preview','production'].includes(stage));
  await identities(db,records,rebuild);
  for(const name of names) {
    const table=applicationTables[name];
    const rows=records.flatMap(({data})=>name===names[0]?[data.conversation]:data.runs);
    const existing=async()=>new Map((await db.prepare('SELECT * FROM '+table).all()).results.map(r=>[r.id,r]));
    const before=await existing();
    const wanted=new Map(rows.map(row=>[row.id,row]));
    for(const [id,row] of before) check(equal(wanted.get(id),row));
    if(rebuild && before.size!==wanted.size) {
      // Keys are from the local schema, never SQL supplied by an archive.
      const columns=(await db.prepare('PRAGMA table_info('+table+')').all()).results.map(r=>r.name);
      const query='INSERT INTO '+table+' VALUES('+columns.map(()=>'?').join(',')+')';
      for(const row of rows) if(!before.has(row.id)) await db.prepare(query).bind(...columns.map(k=>row[k])).run();
    }
    check(equal(rebuild?await existing():before,wanted));
  }
}

async function transcript(stub,object,record,readOnly) {
  const {turns,...meta}=record.data.thread;
  const h={...meta,manifest:record.manifest,ready:false,deleted:false,version:0,published:0};
  if(!readOnly) {
    for(let n=0;n<Math.max(1,turns.length);n+=12)
      await stub.stage(h,n ? turns[n-1].order : -1,turns.slice(n,n+12));
  }
  let before=Number.MAX_SAFE_INTEGER;
  let remaining=turns.length;
  for(;;) {
    const {header,rows,total,object:actual}=await stub.inspectTranscript(h,before);
    if(before===Number.MAX_SAFE_INTEGER) check(total===turns.length);
    check(actual===object && equal(header,{...h,ready:header.ready}) && (!readOnly||header.ready));
    const next=Math.max(remaining-12,0);
    check(equal(rows,turns.slice(next,remaining).reverse().map(turn=>({
      seq:turn.order,run:turn.id,request:turn.requestId,turn,
    }))));
    if(!rows.length) break;
    before=rows.at(-1).seq;
    remaining=next;
  }
  if(!readOnly) {
    await stub.sealTranscript(h);
    const {header}=await stub.inspectTranscript(h,0);
    check(equal(header,{...h,ready:true}));
  }
}

// The expected checksum comes from the protected report (or a fresh, verified
// source projection). 'rebuild' needs only that checksum and the portable file.
// The destination is a private, disconnected generation with no other writers.
export async function importChat(db,{CHAT,list},archive,expected,mode='stage') {
  check(['stage','verify','rebuild'].includes(mode));
  validate(archive,expected);
  const {records,index}=archive;
  const wanted=new Map(index.map(r=>[r.id,{id:r.id,manifest:r.manifest,version:0,deleted_at:null}]));
  const current=async()=>new Map((await db.prepare(
    'SELECT conversation_id AS id,manifest,version,deleted_at FROM chat_directory').all()).results.map(r=>[r.id,r]));
  const directory=await current();
  // Directory activation is all or nothing. An already published generation
  // can only be checked, never repaired from an older snapshot.
  const readOnly=mode==='verify'||directory.size>0;
  if(readOnly) check(equal(directory,wanted));
  const physical=index.map(({id})=>String(CHAT.idFromName(id)));
  const objects=new Set(physical);
  check(objects.size===index.length);
  const found=await list();
  check(found.every(id=>objects.has(id)) && (!readOnly||found.length===index.length));
  await application(db,records,mode==='rebuild' && !readOnly);
  for(const [i,record] of records.entries()) {
    const stub=CHAT.getByName(record.data.thread.id);
    await transcript(stub,physical[i],record,readOnly);
  }
  check(equal(new Set(await list()),objects));
  if(!readOnly && index.length) {
    await db.batch(index.map(({id,manifest})=>db.prepare(
      'INSERT INTO chat_directory(conversation_id,manifest) VALUES(?,?)').bind(id,manifest)));
  }
  check(equal(await current(),wanted));
  return {objects:objects.size,verifiedTurns:index.reduce((s,t)=>s+t.turns,0)};
}
