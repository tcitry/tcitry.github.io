// Run only with loopback bindings. Source documents, object bytes, tokens and
// manifests never enter the aggregate report. New work uses reserved fixture IDs.
import {randomBytes} from 'node:crypto';
import {mkdir, mkdtemp, rm, readdir, stat} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual as equal} from 'node:util';
import {build} from 'esbuild';
import {image,sourceReplica,digest,difference,replay} from './cutover.mjs';
import {localRecovery,withLocalBindings} from './local.mjs';
import {stageObjects} from './objects.mjs';

const check=ok=>{if(!ok) throw Error('REHEARSAL_FAILED');};
const now=()=>performance.now();
const key=(table,id,group='root')=>JSON.stringify([group,table,'trial-'+id]);
const row=(table,id,fields,group)=>({key:key(table,id,group),
  body:JSON.stringify({_id:'trial-'+id,_creationTime:1710000000000.5,...fields})});
const token='only-for-isolated-rehearsal';
const pathname='/isolated-rehearsal/';
const gif=Buffer.from('R0lGODlhAgACAIAAAExpcTFRYSH5BAUAAAAALAAAAAACAAIAAAICjFMAOw==','base64');

function fixture(issuer) {
  const owner=issuer+'|user_trialA', other=issuer+'|user_trialB';
  const page={owner,pathname,title:'Trial',updatedAt:1};
  const comment={owner,pathname,body:'parent',authorName:'A',createdAt:1};
  const stats=(commentCount,likeCount)=>row('commentStats','stats',{pathname,commentCount,likeCount});
  const note=(note,updatedAt)=>row('privateNotes','note',{...page,note,updatedAt});
  const prefs=(likes,updatedAt)=>row('emailPreferences','prefs',{owner,enabled:true,commentReply:true,
    likes,newsletter:false,newComment:false,unsubscribeToken:token,updatedAt});
  const chat=(id,updatedAt)=>row('assistantConversations',id,{threadId:'trial-thread-'+id,
    owner,title:'Conversation',createdAt:1,updatedAt});
  const thread=id=>row('threads','thread-'+id,{status:'active',userId:owner,title:'Conversation'},'agent');
  function turn(order) {
    const base={threadId:'trial-thread-chat',userId:owner,order,status:'success',tool:false};
    const message=(role,stepOrder)=>row('messages',role+order,{...base,stepOrder,
      message:{role,content:role+order},text:role+order},'agent');
    return [
      row('assistantRuns','run'+order,{conversationId:'trial-chat',owner,requestId:'trial-chat-request-'+order,
        promptMessageId:'trial-user'+order,promptOrder:order,status:'completed',createdAt:10+order,
        deadlineAt:50+order,completedAt:20+order,sources:[]}),
      message('user',0),message('assistant',1),
    ];
  }
  const object={key:digest(JSON.stringify(['root','trial-file'])),digest:digest(gif),body:gif.toString('base64')};
  const before=[
    row('bookmarks','remove',page),row('articleLikes','like',{owner,pathname}),
    row('comments','parent',{...comment,imageIds:['trial-image']}),stats(1,1),note('before',1),prefs(true,1),
    row('_storage','file',{size:gif.length,sha256:Buffer.from(object.digest,'hex').toString('base64')}),
    row('commentImages','image',{owner,storageId:'trial-file',purpose:'comment',commentId:'trial-parent',
      contentType:'image/gif',size:gif.length,createdAt:1}),
    row('rateLimits','limit',{key:owner,shard:0,name:'readerWrites',value:1,ts:1710000000000},'rateLimiter'),
    chat('chat',20),thread('chat'),...turn(0),chat('erase',1),thread('erase'),
  ];
  const changes=[
    {key:key('bookmarks','remove'),body:null},{key:key('articleLikes','like'),body:null},
    row('comments','reply',{...comment,owner:other,authorName:'B',body:'reply',createdAt:2,parentId:'trial-parent'}),
    row('notifications','reply',{recipient:owner,kind:'comment_reply',createdAt:2,commentId:'trial-reply'}),
    stats(2,0),note('after',2),prefs(false,2),chat('chat',21),...turn(1),
  ];
  return {before,changes,object,owner,other};
}

// Load only the real preference handlers. No credentials, mail provider or
// source transport are available to this process.
async function preferences() {
  const output=await build({entryPoints:[fileURLToPath(new URL('../../worker/lib/email-preferences.ts',import.meta.url))],
    write:false,bundle:true,platform:'node',format:'esm',logLevel:'silent'});
  return import('data:text/javascript;base64,'+Buffer.from(output.outputFiles[0].contents).toString('base64'));
}

const payload=(state,batch,issuer,emailKey)=>({
  snapshot:{batch,sourceHash:state.revision,entries:state.entries,version:1},objects:state.objects,issuer,emailKey,
});
async function folder(parent,name) {
  const dir=join(parent,name);
  await mkdir(dir,{mode:0o700});
  return dir;
}

async function installed(directory,data) {
  const installed=await localRecovery(directory,data,false);
  const verified=await localRecovery(directory,data,true);
  check(equal(installed,verified) && !verified.quarantined && !Object.values(verified.effects).some(Boolean));
  const {tables,files,chat,limits,privateChats}=verified;
  check(Object.values(tables).every(t=>t.source===t.restored&&!t.missing&&!t.extra&&!t.changed));
  return {tables:Object.keys(tables).length,rows:Object.values(tables).reduce((n,v)=>n+v.source,0),
    objects:chat.objects,turns:chat.verifiedTurns,limits,files:files.files,fileBytes:files.bytes,
    largestChatBytes:Math.max(0,...privateChats.records.map(r=>Buffer.byteLength(JSON.stringify(r))))};
}

async function inbox(db,emailKey) {
  const {freezeEmail,oneClick,mergeUnsubscribes}=await preferences();
  const env={DB:db,EMAIL_TOKEN_KEY:emailKey,CLOUDFLARE_EMAIL_ENABLED:'false'};
  const batch=await freezeEmail(env);
  await oneClick(env,token,'commentReply');
  await oneClick(env,token,'commentReply');
  check(await db.prepare('SELECT count(*) FROM email_unsubscribe_inbox').first('count(*)')===1);
  return async (destination,forward)=>{
    const result=await mergeUnsubscribes(env,batch,destination,forward);
    check(result.done && result.watermark===1);
  };
}

async function verifyOwnerLists(db,snapshot) {
  // Reverse each account's effective lists independently of per-row restore.
  let lists=0;
  for (const [name,table,field] of [
    ['bookmarks','bookmarks','owner'],['readingMarks','reading_marks','owner'],
    ['readingProgress','reading_progress','owner'],['privateNotes','private_notes','owner'],
    ['textAnnotations','text_annotations','owner'],['consultationThreads','consultation_threads','owner'],
    ['notifications','notifications','recipient'],['assistantConversations','assistant_conversations','owner'],
  ]) {
    const byOwner=new Map();
    for(const {key,body} of snapshot.entries) {
      const [group,t,id]=JSON.parse(key);
      if(group!=='root'||t!==name) continue;
      const owner=JSON.parse(body)[field];
      if(!byOwner.has(owner)) byOwner.set(owner,[]);
      byOwner.get(owner).push(id);
    }
    for(const [owner,expected] of byOwner) {
      const {results}=await db.prepare('SELECT id FROM '+table+' WHERE '+field+'=? ORDER BY id').bind(owner).all();
      check(equal(results.map(r=>r.id),expected.sort()));
      lists++;
    }
  }
  return lists;
}

async function size(dir) {
  let bytes=0;
  for(const ent of await readdir(dir,{withFileTypes:true})) {
    const path=join(dir,ent.name);
    check(ent.isFile()||ent.isDirectory());
    bytes+=ent.isDirectory()?await size(path):(await stat(path)).size;
  }
  return bytes;
}

export async function rehearse(directory, baseline={issuer:'https://issuer.invalid',entries:[],objects:[]}) {
  const {issuer}=baseline, f=fixture(issuer);
  const timings={}, start=now();
  const emailKey=randomBytes(32).toString('hex');
  const s0=image([...baseline.entries,...f.before],[...baseline.objects,f.object]);
  const source=sourceReplica(s0);
  const first=await folder(directory,'before');
  try {
    const initial=await installed(first,payload(s0,'rehearsal-before',issuer,emailKey));
    timings.preCopy=now()-start;
    source.admit('edit');
    source.settle('edit',f.changes.slice(0,7));
    source.admit('continue');
    const pause=now();
    source.freeze();
    let late=false,draining=false;
    try { source.admit('stale-tab'); } catch(e) {late=e.message.includes('FROZEN');}
    try { source.seal(); } catch {draining=true;}
    check(late && draining);
    source.settle('continue',f.changes.slice(7));
    source.seal();
    timings.drain=now()-pause;
    const capture=now();
    const s1=source.read();
    const patch=difference(s0,s1);
    check(patch.entries.removed.length===2 && patch.entries.changed.length===4 && patch.entries.added.length===5);
    const rebuilt=replay(s0,patch);
    check(equal(rebuilt,s1));
    // Compare the complete expected outcome, including all historical rows.
    const desired=new Map(s0.entries.map(x=>[x.key,x]));
    for(const item of f.changes) if(item.body===null) desired.delete(item.key); else desired.set(item.key,item);
    check(equal(image([...desired.values()],s0.objects),rebuilt));
    timings.snapshotAndDelta=now()-capture;
    const target=await folder(directory,'after');
    const input=payload(rebuilt,'rehearsal-after',issuer,emailKey);
    const importStart=now();
    const summary=await installed(target,input);
    timings.importAndReconcile=now()-importStart;
    check(summary.turns===initial.turns+1 && summary.objects===initial.objects && summary.files===initial.files);
    const gate=now();
    const state=await withLocalBindings(target,async ({APP:db,FILES})=>{
      const lists=await verifyOwnerLists(db,input.snapshot);
      check((await db.prepare('PRAGMA foreign_key_check').all()).results.length===0);
      check((await db.prepare("SELECT count(*) n FROM notifications WHERE id='trial-reply'").first('n'))===1);
      check(source.read().revision===s1.revision);
      // Removal is confined to the synthetic object in this disposable copy.
      const path='snapshot/'+input.snapshot.batch+'/'+f.object.key;
      await FILES.delete(path);
      let blocked=false;
      try { await stageObjects(FILES,input.snapshot.batch,input.objects,{verifyOnly:true}); }
      catch(e) {blocked=e.message==='MISSING_OBJECT';}
      check(blocked);
      await FILES.put(path,gif,{httpMetadata:{contentType:'image/gif',cacheControl:'private, no-store'}});
      await stageObjects(FILES,input.snapshot.batch,input.objects,{verifyOnly:true});
      await inbox(db,emailKey);
      const d1Bytes=(await db.prepare('SELECT count(*) FROM chat_directory').all()).meta.size_after;
      check(Number.isSafeInteger(d1Bytes) && d1Bytes>0);
      return {lists,d1Bytes};
    });
    timings.verifyAccess=now()-gate;
    // A separate branch consumes the frozen opt-out without enabling target
    // writes. Restore source access only after verifying the exact result.
    const rollback=now();
    const original=sourceReplica(s1);
    try {
      original.freeze();original.seal();
      await withLocalBindings(first,async ({APP:db})=>{
        const finish=await inbox(db,emailKey);
        await finish('source',async (value,kind)=>{
          original.optOut(key('emailPreferences','prefs'),value,kind);
          return true;
        });
      });
      const expected=s1.entries.map(item=>{
        if(item.key!==key('emailPreferences','prefs')) return item;
        return {...item,body:JSON.stringify({...JSON.parse(item.body),commentReply:false})};
      });
      original.resume(image(expected,s1.objects).revision);
      original.admit('source-reopened');
    } finally {original.close();}
    timings.rollbackA=now()-rollback;
    const release=now();
    const point=await withLocalBindings(target,async ({APP:db})=>{
      check(source.read().revision===s1.revision);
      const finish=await inbox(db,emailKey);
      await finish('target');
      return checkpoint(db);
    });
    timings.release=now()-release;
    timings.pause=now()-pause-timings.rollbackA;
    for(const name of Object.keys(timings)) timings[name]=Number(timings[name].toFixed(3));
    const result={...summary,...state,timings,added:patch.entries.added.length,changed:patch.entries.changed.length,
      deleted:patch.entries.removed.length,d1AndR2Bytes:await size(join(target,'state')),
      doBytes:await size(join(target,'chat-state')),lateRejected:late,drainBlocked:draining};
    return {result,backup:{input,point}};
  } finally { source.close(); }
}

// Deliberately leave one pending deletion and one pending notification.
// Both must survive a clean restart without allowing a second delivery.
async function readState(db) {
  const directory=(await db.prepare('SELECT * FROM chat_directory ORDER BY conversation_id').all()).results;
  const pending=(await db.prepare('SELECT * FROM outbox ORDER BY id').all()).results;
  const prefs=await db.prepare("SELECT likes,comment_reply FROM email_preferences WHERE id='trial-prefs'").first();
  check(prefs.likes===0 && prefs.comment_reply===0);
  check(directory.filter(r=>r.deleted_at!==null).length===1 &&
    directory.some(r=>r.conversation_id==='trial-erase' && r.deleted_at>0 && r.purged_at===null));
  check(pending.length===1 && pending[0].status==='ready' && pending[0].delivery_attempts===0);
  const progress=(await db.prepare('SELECT * FROM email_unsubscribe_progress').all()).results;
  const receipts=(await db.prepare('SELECT seq,batch,digest,category FROM email_unsubscribe_inbox').all()).results;
  const mode=await db.prepare('SELECT mode,batch FROM email_runtime WHERE id=1').first();
  check(mode.mode==='active' && receipts.length===1 && progress.length===1 &&
    progress[0].destination==='target' && progress[0].batch===mode.batch && receipts[0].batch===mode.batch &&
    progress[0].watermark===receipts[0].seq && receipts[0].category==='commentReply');
  return {directory,pending,prefs,progress,receipts,mode};
}

async function checkpoint(db,at=Date.now()) {
  const results=await db.batch([
    db.prepare("UPDATE chat_directory SET deleted_at=?,version=version+1 WHERE conversation_id='trial-erase' AND deleted_at IS NULL").bind(at),
    db.prepare(`INSERT INTO outbox(id,event_key,kind,resource_id,revision,not_before,created_at,updated_at,next_at)
      VALUES('trial-event','trial-event','comment-reply','trial-reply','reply-v1:1',?,?,?,?)`).bind(at,at,at,at),
  ]);
  check(results.every(r=>r.meta.changes>=1));
  return {at,...await readState(db)};
}

export async function recoverPoint(parent,{input,point}) {
  const start=now();
  const fresh=await folder(parent,'independent');
  const count=await installed(fresh,input);
  await withLocalBindings(fresh,async ({APP:db})=>{
    const finish=await inbox(db,input.emailKey);
    await finish('target');
    // Replay the recorded post-import rows, not a freshly generated fixture.
    // Limit this recovery path to the two known synthetic writes.
    const tombstones=point.directory.filter(row=>row.deleted_at!==null);
    const [chat]=tombstones, [event]=point.pending;
    check(tombstones.length===1 && chat.conversation_id==='trial-erase' && chat.deleted_at===point.at &&
      chat.purged_at===null && point.pending.length===1 && event.id==='trial-event' &&
      event.event_key==='trial-event' && event.kind==='comment-reply' && event.resource_id==='trial-reply' &&
      event.created_at===point.at && event.status==='ready' && event.delivery_attempts===0);
    const restored=await db.batch([
      db.prepare('UPDATE chat_directory SET deleted_at=?,version=? WHERE conversation_id=? AND version=? AND deleted_at IS NULL')
        .bind(chat.deleted_at,chat.version,chat.conversation_id,chat.version-1),
      db.prepare(`INSERT INTO outbox(id,event_key,kind,resource_id,revision,not_before,created_at,updated_at,
        status,generation,dispatch_attempts,delivery_attempts,next_at)
        SELECT ?,?,?,?,?,?,?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM notifications WHERE id=?)`)
        .bind(event.id,event.event_key,event.kind,event.resource_id,event.revision,event.not_before,
          event.created_at,event.updated_at,event.status,event.generation,event.dispatch_attempts,
          event.delivery_attempts,event.next_at,event.resource_id),
    ]);
    check(restored.every(r=>r.meta.changes>=1));
    check(equal({at:point.at,...await readState(db)},point));
  });
  // Cold open from disk, with no access to the original D1, DO or R2 stores.
  await withLocalBindings(fresh,async ({APP:db,FILES})=>{
    check(equal({at:point.at,...await readState(db)},point));
    await stageObjects(FILES,input.snapshot.batch,input.objects,{verifyOnly:true});
    check((await db.prepare('PRAGMA foreign_key_check').all()).results.length===0);
  });
  return {...count,restoreMs:Math.ceil(now()-start),deletedChats:1,pendingDeliveries:1};
}

if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  // No paths, accounts, SQL or archives from CLI arguments.
  check(process.argv.length===2);
  const dir=await mkdtemp(join(tmpdir(),'cutover-synthetic-'));
  try {
    const {result,backup}=await rehearse(dir);
    const independent=await recoverPoint(dir,structuredClone(backup));
    console.log(JSON.stringify({result,independent}));
  } finally { await rm(dir,{recursive:true,force:true,maxRetries:4}); }
}
