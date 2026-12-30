import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = new URL('../', import.meta.url);
const bundle = await build({
  stdin: { resolveDir:fileURLToPath(root), contents:`
    export { consultationRequest } from './worker/lib/consultations';
    export { readAttachment } from './worker/lib/attachment-access';
  ` },
  format:'esm', platform:'node', bundle:true, write:false,
  plugins:[{
    name:'local-runtime',
    setup(build) {
      build.onResolve({filter:/^@clerk\/backend$/}, () => ({ path:import.meta.resolve('@clerk/backend'), external:true }));
    },
  }],
});
const { consultationRequest, readAttachment } = await import(
  'data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'));

const issuer = 'https://issuer.invalid';
function account(name, plan = 'u:pro') {
  return { owner:issuer + '|' + name, sid:'session-' + name, expiresAt:Number.MAX_SAFE_INTEGER,
    plan, ready:true, isAdmin:name === 'author' };
}
const alice = account('alice'), bob = account('bob'), author = account('author','u:free');
const free = account('alice','u:free');
const pagination = (numItems = 20, cursor = null) => ({ paginationOpts:{ numItems, cursor } });
const fail = (call, code) => assert.rejects(call, error => error.message === code);
const start = { title:'  Sample  ', content:'  First  ', requestId:'fixture-start-001' };
const append = (threadId, content = 'Next') => ({ threadId, content, requestId:randomUUID() });
const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==','base64');

function fixture(t) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  sql.exec('PRAGMA foreign_keys=ON');
  const dir = new URL('migrations/', root);
  for (const name of readdirSync(dir).filter(name => /^000[1-8]_/.test(name)).sort()) {
    sql.exec(readFileSync(new URL(name, dir), 'utf8'));
  }
  sql.exec("INSERT INTO backend_environment VALUES(1,'dev')");
  sql.exec("INSERT INTO social_runtime VALUES(1,'isolated-v1')");
  const db = {
    withSession(mode) {
      assert.equal(mode,'first-primary');
      return this;
    },
    prepare(query) {
      const statement = sql.prepare(query);
      return { bind(...values) {
        return {
          first: async () => statement.get(...values) ?? null,
          all: async () => ({ results:statement.all(...values) }),
          run: () => ({ meta:statement.run(...values) }),
        };
      } };
    },
    async batch(statements) {
      sql.exec('BEGIN');
      try {
        const results = statements.map(statement => statement.run());
        sql.exec('COMMIT');
        return results;
      } catch (error) {
        sql.exec('ROLLBACK');
        throw error;
      }
    },
  };
  const files = new Map();
  const bucket = {
    async get(key) {
      const bytes = files.get(key);
      return bytes && { size:bytes.length, arrayBuffer:async () => Uint8Array.from(bytes).buffer };
    },
  };
  function image(id, user = alice, purpose = 'consultation') {
    const key = 'uploads/' + id, digest = createHash('sha256').update(gif).digest('hex');
    files.set(key,gif);
    const now = Date.now();
    sql.prepare(`INSERT INTO attachment_uploads
      (id,owner,purpose,request_id,object_key,sha256,size,content_type,created_at,state)
      VALUES(?,?,?,?,?,?,?,'image/gif',?,'ready')`).run(id,user.owner,purpose,randomUUID(),key,digest,gif.length,now);
    sql.prepare(`INSERT INTO comment_images
      (id,creation_time,owner,object_key,sha256,size,content_type,purpose,created_at)
      VALUES(?,?,?,?,?,?,'image/gif',?,?)`).run(id,now,user.owner,key,digest,gif.length,purpose,now);
  }
  const env = { DB:db, ATTACHMENTS:bucket, CLERK_FRONTEND_API_URL:issuer,
    CLERK_PRO_PLAN_SLUG:'pro', CONSULTATION_ADMIN_TOKEN_IDENTIFIER:author.owner };
  const call = (user, action, input = {}) =>
    consultationRequest(env,user,action.includes('.') ? action : 'consultations.' + action,input);
  const read = (user,id) => readAttachment(db,bucket,user,'consultation',id);
  const counts = () => ['consultation_threads','consultation_messages','notifications','operation_receipts',
    'rate_limit_charges'].map(table => sql.prepare('SELECT count(*) AS n FROM ' + table).get().n);
  return {sql,db,env,bucket,files,image,call,counts,read};
}

test('member and author see only authorized history, including after lapse and revocation', async t => {
  const {call,env,counts} = fixture(t);
  const threadId = await call(alice,'start',start);
  const args = {threadId};
  assert.deepEqual(counts(),[1,1,1,1,1]);
  for (const user of [alice,free,author]) {
    const thread = await call(user,'getThread',args);
    assert.deepEqual(Object.keys(thread).sort(),['_id','createdAt','status','title','updatedAt']);
    assert.equal(thread.status,'waiting');
    assert.equal(thread.title,'Sample');
    const messages = await call(user,'listMessages',{...args,...pagination()});
    assert.equal(messages.page[0].content,'First');
    assert.doesNotMatch(JSON.stringify(messages),/owner|requestId|senderIdentity|issuer|session|fixture/);
  }
  assert.equal((await call(author,'listThreads',pagination())).page.length,0);
  assert.equal((await call(author,'listInbox',pagination())).page.length,1);
  await fail(call(alice,'reply',append(threadId)),'FORBIDDEN');
  await fail(call(author,'send',append(threadId)),'NOT_FOUND');
  await fail(call(free,'send',append(threadId)),'PRO_REQUIRED');
  for (const outsider of [bob, { ...author,owner:'https://other.invalid|author' }]) {
    await fail(call(outsider,'listInbox',pagination()),'FORBIDDEN');
    await fail(call(outsider,'getThread',args),'NOT_FOUND');
    await fail(call(outsider,'listMessages',{...args,...pagination()}),'NOT_FOUND');
    await fail(call(outsider,'send',append(threadId)),'NOT_FOUND');
    await fail(call(outsider,'reply',append(threadId)),'NOT_FOUND');
    await fail(call(outsider,'close',args),'NOT_FOUND');
  }
  env.CONSULTATION_ADMIN_TOKEN_IDENTIFIER = issuer + '|replacement';
  await fail(call(author,'listInbox',pagination()),'FORBIDDEN');
  await fail(call(author,'reply',append(threadId)),'NOT_FOUND');
  assert.equal(await call(author,'notifications.hasUnread'),false);
  assert.equal((await call(author,'notifications.list',pagination())).page[0].target,null);
  assert.deepEqual(counts(),[1,1,1,1,1]);
});

test('plan, session and configuration errors cannot be bypassed with caller-supplied fields', async t => {
  const {call,env,counts} = fixture(t);
  for (const actor of [null,{...alice,expiresAt:0}]) {
    for (const action of ['listThreads','listMessages','getThread','start','send','reply','close',
      'notifications.list','notifications.unreadCount','notifications.markRead']) {
      await fail(call(actor,action),'UNAUTHENTICATED');
    }
  }
  for (const plan of ['u:free','o:pro','u:proplus']) {
    await fail(call({...alice,plan},'start',start),'PRO_REQUIRED');
  }
  for (const plan of [undefined,'','not-a-plan']) {
    await fail(call({...alice,plan},'start',start),'CLAIMS_UNAVAILABLE');
  }
  for (const bad of [{title:''},{title:'x'.repeat(161)},{content:''},{content:'x'.repeat(10001)},
    {content:'x\u0000y'},{content:'bad\udfff'},{requestId:'short'},{imageIds:['x','x']},{imageIds:null},
    {imageIds:['a','b','c','d','e']},{senderIdentity:author.owner},{recipient:bob.owner},{isPro:true}]) {
    await fail(call(alice,'start',{...start,...bad}),'INVALID_INPUT');
  }
  for (const bad of [pagination(0),pagination(51),pagination(1,'invalid'),
    {paginationOpts:{numItems:1,cursor:null,maximumRowsRead:101}}]) {
    await fail(call(alice,'listThreads',bad),'INVALID_INPUT');
  }
  env.CLERK_PRO_PLAN_SLUG = '';
  await fail(call(alice,'start',start),'PRO_REQUIRED');
  env.CLERK_PRO_PLAN_SLUG = 'pro';
  env.CONSULTATION_ADMIN_TOKEN_IDENTIFIER = '';
  await fail(call(alice,'start',start),'CONSULTATION_UNAVAILABLE');
  assert.deepEqual(counts(),[0,0,0,0,0]);
  env.CONSULTATION_ADMIN_TOKEN_IDENTIFIER = author.owner;
  for (const plan of ['uo:pro','ou:pro']) {
    await call({...alice,plan},'start',{...start,requestId:randomUUID()});
  }
  assert.deepEqual(counts(),[2,2,2,2,2]);
});

test('pre-migration messages without receipts replay after close and lapse only for identical input', async t => {
  const {call,sql,counts} = fixture(t);
  sql.prepare("INSERT INTO consultation_threads VALUES('old',1.3,?,'Sample','closed',1,4,?)")
    .run(alice.owner,start.requestId);
  const seed = sql.prepare(`INSERT INTO consultation_messages VALUES(?,?,'old',?,?,?,?,?,?)`);
  seed.run('m1',1.4,'member','First',1,start.requestId,alice.owner,null);
  seed.run('m2',2.4,'member','Next',2,'historical-followup',alice.owner,'["second","first"]');
  seed.run('m3',3.4,'author','Answer',3,'historical-reply',author.owner,null);
  const followup = {threadId:'old',content:'Next',requestId:'historical-followup',imageIds:['second','first']};
  assert.equal(await call(free,'start',start),'old');
  assert.equal(await call({...free,plan:undefined},'send',followup),'m2');
  assert.equal(await call(author,'reply',{threadId:'old',content:'Answer',requestId:'historical-reply'}),'m3');
  await fail(call(free,'start',{...start,title:'Changed'}),'REQUEST_CONFLICT');
  await fail(call(free,'send',{...followup,imageIds:['first','second']}),'REQUEST_CONFLICT');
  await fail(call(free,'send',{...followup,content:'Edited'}),'REQUEST_CONFLICT');
  await fail(call(free,'send',append('old')),'THREAD_CLOSED');
  await fail(call(bob,'send',followup),'NOT_FOUND');
  assert.deepEqual(counts(),[1,3,0,0,0]);
});

test('two devices sending and retrying under a fixed clock produce a strict order and exactly one notification each', async t => {
  const {call,counts,sql} = fixture(t);
  const time = Date.now();
  t.mock.method(Date,'now',() => time);
  const device = {...alice,sid:'second-device'};
  const [threadId,same] = await Promise.all([call(alice,'start',start),call(device,'start',start)]);
  assert.equal(threadId,same);
  assert.deepEqual(sql.prepare('SELECT target FROM social_pending ORDER BY target').all().map(r=>r.target),
    ['',alice.owner,author.owner]);
  const one = append(threadId,'A'), two = append(threadId,'B');
  const [a,b,replay] = await Promise.all([call(alice,'send',one),call(device,'send',two),call(device,'send',one)]);
  assert.notEqual(a,b);
  assert.equal(a,replay);
  const reply = append(threadId,'Reply');
  const replyId = await call(author,'reply',reply);
  const thread = await call(free,'getThread',{threadId});
  assert.equal(thread.status,'replied');
  assert.equal(thread.updatedAt,time + 3);
  const messages = (await call(free,'listMessages',{threadId,...pagination()})).page;
  assert.deepEqual(messages.map(m => m.createdAt),[time+3,time+2,time+1,time]);
  assert.equal(messages[0]._id,replyId);
  assert.deepEqual(counts(),[1,4,4,4,4]);
  const notice = (await call(free,'notifications.list',pagination())).page[0];
  assert.deepEqual(notice.target,{kind:'consultation',threadId,messageId:replyId,title:'Sample'});
  assert.equal(await call(author,'notifications.unreadCount'),3);
  await fail(call(bob,'notifications.markRead',{id:notice._id}),'NOT_FOUND');
  await call(free,'notifications.markRead',{id:notice._id});
  assert.equal(await call(device,'notifications.hasUnread'),false);
  t.mock.method(Date,'now',() => time+5);
  await call(device,'notifications.markRead',{id:notice._id});
  assert.equal((await call(alice,'notifications.list',pagination())).page[0].readAt,time);
  const third = append(threadId);
  await call(alice,'send',third);
  assert.equal((await call(alice,'getThread',{threadId})).status,'waiting');
  await Promise.all([call(free,'close',{threadId}),call(author,'close',{threadId})]);
  assert.equal((await call(alice,'getThread',{threadId})).status,'closed');
  await fail(call(author,'reply',append(threadId)),'THREAD_CLOSED');
  assert.equal(await call(author,'reply',reply),replyId);
  assert.equal(await call(free,'send',one),a);
  assert.equal(await call(free,'start',start),threadId);
  assert.deepEqual(counts(),[1,5,5,5,6]);
  assert.equal(sql.prepare("SELECT count(*) AS n FROM rate_limit_charges WHERE name='consultationWrites'").get().n,6);
});

test('sender and operation namespaces prevent cross-role, cross-thread and self notifications', async t => {
  const {call,counts} = fixture(t);
  const aliceThread = await call(alice,'start',start);
  const other = await call(bob,'start',start);
  assert.notEqual(other,aliceThread);
  const member = {...author,plan:'u:pro'};
  const own = await call(member,'start',start);
  const follow = append(own);
  await call(member,'send',follow);
  await fail(call(author,'reply',follow),'REQUEST_CONFLICT');
  const reply = append(own);
  await call(author,'reply',reply);
  await fail(call(member,'send',reply),'REQUEST_CONFLICT');
  await fail(call(author,'reply',{...reply,threadId:aliceThread}),'REQUEST_CONFLICT');
  await fail(call(member,'send',{threadId:own,content:start.content,requestId:start.requestId}),'REQUEST_CONFLICT');
  assert.deepEqual(counts(),[3,5,2,5,5]);
});

test('image-only messages preserve order, reject cross-account binding and use private reads', async t => {
  const {call,counts,image,read} = fixture(t);
  image('z');
  image('a');
  image('foreign',bob);
  image('comment-draft',alice,'comment');
  image('answer',author);
  for (const bad of ['foreign','comment-draft','missing']) {
    await fail(call(alice,'start',{...start,content:'',imageIds:[bad]}),'INVALID_ATTACHMENT');
  }
  assert.deepEqual(counts(),[0,0,0,0,0]);
  const input = {...start,content:'',imageIds:['z','a']};
  const [threadId,retry] = await Promise.all([call(alice,'start',input),call(alice,'start',input)]);
  assert.equal(threadId,retry);
  assert.equal(await call(free,'start',input),threadId);
  await fail(call(free,'start',{...input,imageIds:['a','z']}),'REQUEST_CONFLICT');
  await fail(call(alice,'send',{...append(threadId),imageIds:['z']}),'INVALID_ATTACHMENT');
  await call(author,'reply',{...append(threadId,''),imageIds:['answer']});
  await call(free,'close',{threadId});
  const messages = (await call(free,'listMessages',{threadId,...pagination()})).page;
  assert.deepEqual(messages.map(row => row.images.map(img => img.id)),[['answer'],['z','a']]);
  assert.doesNotMatch(JSON.stringify(messages),/uploads|snapshot|senderIdentity|requestId/);
  for (const name of ['z','a','answer']) {
    for (const user of [free,author]) {
      const response = await read(user,name);
      assert.equal(response.status,200);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()),gif);
    }
    for (const user of [bob,null]) assert.equal((await read(user,name)).status,404);
  }
  assert.deepEqual(counts(),[1,2,2,2,3]);
});

test('closing while an attachment is being verified rolls back the pending message and its charge', async t => {
  const {call,counts,image,bucket,sql} = fixture(t);
  const threadId = await call(alice,'start',start);
  image('late');
  const get = bucket.get;
  bucket.get = async key => {
    await call(author,'close',{threadId});
    return get(key);
  };
  await fail(call(alice,'send',{...append(threadId),imageIds:['late']}),'THREAD_CLOSED');
  assert.equal((await call(author,'getThread',{threadId})).status,'closed');
  assert.equal(sql.prepare("SELECT message_id FROM comment_images WHERE id='late'").get().message_id,null);
  assert.deepEqual(counts(),[1,1,1,1,2]);
});

test('a failed notification or late attachment conflict cannot commit a paid write', async t => {
  const {call,counts,image,sql,bucket} = fixture(t);
  sql.exec("CREATE TRIGGER deny BEFORE INSERT ON notifications BEGIN SELECT RAISE(ABORT,'synthetic'); END");
  await assert.rejects(call(alice,'start',start));
  assert.deepEqual(counts(),[0,0,0,0,0]);
  sql.exec('DROP TRIGGER deny');
  image('claim');
  const get = bucket.get;
  bucket.get = async key => {
    sql.exec("UPDATE attachment_uploads SET state='retired' WHERE id='claim'");
    return get(key);
  };
  await assert.rejects(call(alice,'start',{...start,imageIds:['claim']}));
  assert.deepEqual(counts(),[0,0,0,0,0]);
  assert.equal(sql.prepare('SELECT count(*) n FROM social_pending').get().n,0);
});

test('lost acknowledgement reuses the committed thread without sending notifications twice', async t => {
  const {call,db,counts} = fixture(t);
  const batch = db.batch;
  db.batch = async statements => {
    await batch(statements);
    throw Error('lost');
  };
  await assert.rejects(call(alice,'start',start));
  db.batch = batch;
  const id = await call(free,'start',start);
  assert.equal(id,(await call(free,'listThreads',pagination())).page[0]._id);
  assert.deepEqual(counts(),[1,1,1,1,1]);
});

test('ordinary members and authors each have an independent quota shared across their writes', async t => {
  const {call,counts} = fixture(t);
  const now = Date.now();
  t.mock.method(Date,'now',() => now);
  const threadId = await call(alice,'start',start);
  for (let i = 0; i < 9; i++) await call(alice,'send',append(threadId));
  await fail(call(alice,'send',append(threadId)),'RATE_LIMITED');
  await fail(call(alice,'start',{...start,requestId:randomUUID()}),'RATE_LIMITED');
  await fail(call(alice,'close',{threadId}),'RATE_LIMITED');
  assert.equal(await call(alice,'start',start),threadId);
  const answer = append(threadId);
  const answerId = await call(author,'reply',answer);
  for (let i = 0; i < 9; i++) await call(author,'reply',append(threadId));
  await fail(call(author,'reply',append(threadId)),'RATE_LIMITED');
  assert.equal(await call(author,'reply',answer),answerId);
  assert.deepEqual(counts(),[1,20,20,20,20]);
});

test('stable pagination binds inbox, history and notification cursors to their owner and view', async t => {
  const {call,sql} = fixture(t);
  const now = Date.now();
  t.mock.method(Date,'now',() => now);
  const first = await call(alice,'start',start);
  const second = await call(alice,'start',{...start,requestId:randomUUID()});
  const other = await call(bob,'start',start);
  const mine = await call(alice,'listThreads',pagination(1));
  assert.equal(mine.isDone,false);
  await fail(call(bob,'listThreads',pagination(1,mine.continueCursor)),'INVALID_INPUT');
  await fail(call(author,'listInbox',pagination(1,mine.continueCursor)),'INVALID_INPUT');
  const rest = await call(alice,'listThreads',pagination(1,mine.continueCursor));
  assert.deepEqual(new Set([mine.page[0]._id,rest.page[0]._id]),new Set([first,second]));
  assert.equal(rest.isDone,true);
  const inbox = await call(author,'listInbox',pagination(2));
  const last = await call(author,'listInbox',pagination(2,inbox.continueCursor));
  assert.deepEqual(new Set([...inbox.page,...last.page].map(r=>r._id)),new Set([first,second,other]));
  const notices = await call(author,'notifications.list',pagination(1));
  const next = await call(author,'notifications.list',pagination(2,notices.continueCursor));
  assert.deepEqual(new Set([...notices.page,...next.page].map(r=>r.target.threadId)),new Set([first,second,other]));
  await call(alice,'send',append(first,'Second'));
  const older = await call(alice,'listMessages',{threadId:first,...pagination(1)});
  assert.equal(older.page[0].content,'Second');
  await fail(call(alice,'listMessages',{threadId:second,...pagination(1,older.continueCursor)}),'INVALID_INPUT');
  const end = await call(alice,'listMessages',{threadId:first,...pagination(1,older.continueCursor)});
  assert.equal(end.page[0].content,'First');
  assert.equal(end.isDone,true);
  sql.prepare("UPDATE notifications SET message_id='missing' WHERE recipient=?").run(author.owner);
  assert.equal(await call(author,'notifications.unreadCount'),0);
  assert.ok((await call(author,'notifications.list',pagination())).page.every(r=>r.target === null));
});

test('comment targets require a matching parent or current author and never expose deleted text', async t => {
  const {sql,call} = fixture(t);
  const comment = sql.prepare(`INSERT INTO comments(id,creation_time,owner,pathname,author_name,body,created_at,parent_id)
    VALUES(?,1,?,'/legacy/','Private name','Private body',1,?)`);
  comment.run('old',alice.owner,null);
  comment.run('reply',bob.owner,'old');
  const insert = sql.prepare('INSERT INTO notifications(id,creation_time,recipient,kind,created_at,comment_id) VALUES(?,1,?,?,1,?)');
  insert.run('n1',alice.owner,'comment_reply','reply');
  insert.run('n2',bob.owner,'comment_reply','reply');
  insert.run('n3',author.owner,'new_comment','reply');
  insert.run('n4',alice.owner,'new_comment','reply');
  sql.exec("UPDATE comments SET deleted_at=2,body='',author_name='' WHERE id='old'");
  const notice = async actor => (await call(actor,'notifications.list',pagination())).page;
  const target = {kind:'comment',pathname:'/legacy/',commentId:'reply'};
  assert.deepEqual((await notice(alice)).find(n=>n._id==='n1').target,target);
  assert.deepEqual((await notice(author))[0].target,{...target,threaded:true});
  assert.equal(await call(alice,'notifications.unreadCount'),1);
  assert.equal(await call(bob,'notifications.unreadCount'),0);
  assert.equal((await notice(bob))[0].target,null);
  sql.exec("UPDATE comments SET deleted_at=3,body='',author_name='' WHERE id='reply'");
  for (const user of [alice,author]) {
    assert.equal(await call(user,'notifications.hasUnread'),false);
    const list = await notice(user);
    assert.ok(list.every(n=>n.target===null));
    assert.doesNotMatch(JSON.stringify(list),/Private|legacy|issuer|commentId/);
  }
});

test('unread badge filters the original first 100 unread rows and keeps zero readAt timestamps', async t => {
  const {sql,call} = fixture(t);
  sql.prepare(`INSERT INTO comments(id,creation_time,owner,pathname,author_name,body,created_at)
    VALUES('parent',1,?,'/article/','Name','Text',1)`).run(alice.owner);
  const create = sql.prepare(`INSERT INTO notifications(id,creation_time,recipient,kind,created_at,read_at,comment_id)
    VALUES(?,?,?,'new_comment',?,?,?)`);
  create.run('seen',0,author.owner,200,0,'parent');
  create.run('stale',1,author.owner,1,null,'gone');
  for (let i = 2; i < 112; i++) create.run('n'+i,i,author.owner,i,null,'parent');
  assert.equal(await call(author,'notifications.unreadCount'),99);
  await call(author,'notifications.markRead',{id:'stale'});
  assert.equal(await call(author,'notifications.unreadCount'),100);
  await call(author,'notifications.markRead',{id:'seen'});
  assert.equal((await call(author,'notifications.list',pagination(1))).page[0].readAt,0);
  assert.equal(await call(alice,'notifications.unreadCount'),0);
});

test('an unread notification stays unread if D1 executes the update after session expiry', async t => {
  const {sql,call} = fixture(t);
  sql.prepare("INSERT INTO notifications(id,creation_time,recipient,kind,created_at) VALUES('n',1,?,'new_comment',1)")
    .run(author.owner);
  const earlier = Date.now() - 60_000;
  t.mock.method(Date,'now',() => earlier);
  await fail(call({...author,expiresAt:earlier + 1},'notifications.markRead',{id:'n'}),'UNAUTHENTICATED');
  assert.equal(sql.prepare("SELECT read_at FROM notifications WHERE id='n'").get().read_at,null);
});
