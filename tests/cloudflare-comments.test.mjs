import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const bundle = await build({stdin: {
  resolveDir:fileURLToPath(new URL('../', import.meta.url)), contents:
    "export {commentRequest} from './worker/lib/comments.ts';" +
    "export {uploadAttachment} from './worker/lib/attachment-lifecycle.ts';" +
    "export {readAttachment} from './worker/lib/attachment-access.ts';",
}, platform:'node', format:'esm', bundle:true, write:false});
const { commentRequest, uploadAttachment, readAttachment } =
  await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'));

const alice = {owner:'https://issuer.invalid|alice', expiresAt:Number.MAX_SAFE_INTEGER, ready:true, isAdmin:false,
  username:'Alice', email:'Alice@example.invalid', imageUrl:'https://avatar.invalid/alice'};
const bob = {...alice, owner:'https://issuer.invalid|bob', username:'Bob', imageUrl:undefined, email:undefined};
const author = {...bob, owner:'https://issuer.invalid|author', username:'Author', isAdmin:true};
const pathname = '/posts/sample/';
const other = '/posts/other/';
const paging = (numItems = 20, cursor = null) => ({paginationOpts:{numItems,cursor}});
const post = (body='Sample', extra={}) => ({pathname,body,requestId:randomUUID(),...extra});
const vote = (liked=true, extra={}) => ({pathname,liked,requestId:randomUUID(),...extra});
const rejects = (promise, code) => assert.rejects(promise, error => error.message === code);

function fixture(t, mail = false) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  sql.exec('PRAGMA foreign_keys=ON');
  const dir = new URL('../migrations/',import.meta.url);
  for (const file of readdirSync(dir).filter(n => /^000[1-9]_/.test(n)).sort()) {
    sql.exec(readFileSync(new URL(file,dir),'utf8'));
  }
  sql.prepare('INSERT INTO backend_environment VALUES(1,?)').run(mail?'production':'dev');
  sql.exec("INSERT INTO social_runtime VALUES(1,'isolated-v1'); INSERT INTO email_runtime VALUES(1,'active',1)");
  const DB = {
    withSession(mode) { assert.equal(mode,'first-primary'); return this; },
    prepare(query) {
      const statement = sql.prepare(query);
      return { bind(...params) { return {
        first:async () => statement.get(...params) ?? null,
        all:async () => ({results:statement.all(...params)}),
        run:() => ({meta:statement.run(...params)}),
      }; } };
    },
    async batch(statements) {
      sql.exec('BEGIN');
      try {
        const result = statements.map(s => s.run());
        sql.exec('COMMIT');
        return result;
      } catch (error) {
        sql.exec('ROLLBACK');
        throw error;
      }
    },
  };
  const files = new Map();
  const ATTACHMENTS = {
    put:async (key,bytes) => files.set(key,bytes),
    async get(key) {
      const bytes = files.get(key);
      return bytes && {size:bytes.length, arrayBuffer:async () => bytes.slice().buffer,
        httpMetadata:{contentType:'image/gif'}, body:{cancel:async () => {}}};
    },
  };
  const upload = async (actor=alice, purpose='comment') => (await uploadAttachment(DB,ATTACHMENTS,actor,purpose,
    new Request('https://example.invalid/',{method:'POST',headers:{'x-request-id':randomUUID(),'content-type':'image/gif'},
      body:Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==','base64')}))).imageId;
  const env = {DB,ATTACHMENTS,CONSULTATION_ADMIN_TOKEN_IDENTIFIER:author.owner,
    EMAIL_TOKEN_KEY:'ef'.repeat(32), EMAIL_TARGET:'cloudflare', APP_ENV:mail?'production':'dev', SITE_ORIGIN:'https://yindongliang.com',
    BACKEND_READS_ENABLED:'true',BACKEND_WRITES_ENABLED:'true',CLOUDFLARE_EMAIL_ACCOUNT_ID:'a'.repeat(32),
    CLOUDFLARE_EMAIL_API_TOKEN:'fixture',CLOUDFLARE_EMAIL_FROM:'example@example.test',
    CLOUDFLARE_EMAIL_ENABLED:'false',SIDE_EFFECTS_ENABLED:'false'};
  const call = (name,args={},user=alice) => commentRequest(env,user,
    name.includes('.') ? name : 'comments.'+name,args);
  const one = (query,...args) => sql.prepare(query).get(...args);
  const count = table => one('SELECT count(*) n FROM '+table).n;
  const summary = (path=pathname) => call('getSummary',{pathname:path},null);
  const list = (user=alice,path=pathname) => call('list',{pathname:path,...paging()},user).then(r => r.page);
  return {sql,env,call,summary,list,one,count,upload};
}

test('anonymous responses only contain counts; moved paths resolve old parents, IDs and likes', async t => {
  const {call,summary,list} = fixture(t);
  const old = '/docs/C-C++/cpp-basics/';
  const current = '/docs/Linux/c-cpp/cpp-basics/';
  for (const action of ['list','listMine','listAdmin','add','getMyLike','setLike','remove','syncMyAuthorImage',
    'setCommentLike','listLikedArticles','articleLikes.listAdmin']) {
    await rejects(call(action,{},null),'UNAUTHENTICATED');
  }
  assert.deepEqual(await summary(old),{commentCount:0,likeCount:0});
  const parentId = await call('add',post('First',{pathname:old}));
  const child = await call('add',post('Second',{pathname:current,parentId}),bob);
  await call('setLike',vote(true,{pathname:old}),bob);
  await call('setCommentLike',vote(true,{pathname:current,commentId:child}));
  assert.deepEqual(await summary(current),{commentCount:2,likeCount:1});
  assert.deepEqual(await summary(old),await summary(current));
  assert.equal(await call('getMyLike',{pathname:current},bob),true);
  assert.equal(await call('getMyLike',{pathname:old},alice),false);
  const rows = await list(alice,old);
  assert.deepEqual(rows,await list(alice,current));
  assert.deepEqual(rows.find(r => r.id === child).replyTo,{id:parentId,authorName:'Alice',deleted:false});
  assert.equal(rows.find(r => r.id === child).likedByMe,true);
  assert.doesNotMatch(JSON.stringify(rows),/issuer.invalid|example.invalid|owner|email|externalId|requestId/);
  await rejects(call('add',post('Wrong',{parentId})),'INVALID_INPUT');
  await rejects(call('setCommentLike',vote(false,{commentId:child})),'NOT_FOUND');
  assert.equal((await list(bob,current)).find(r => r.id === child).likeCount,1);
});

test('only signed profile fields may identify a writer; malformed paths, bodies and pagination are rejected', async t => {
  const {call,summary,list,count} = fixture(t);
  for (const path of ['/','/docs/','/tags/test/','/chat/a/','//host','/links/./','/weekly/%2F','/posts/%zz',
    '/posts/test#foo','/about/?x','/posts/a\\b','/posts/\ud800','/posts/%00','/posts/'+'x'.repeat(1024)]) {
    await rejects(summary(path),'INVALID_INPUT');
    await rejects(call('add',post('invalid',{pathname:path})),'INVALID_INPUT');
  }
  await rejects(call('add',post(),{...alice,username:undefined}),'USERNAME_UNAVAILABLE');
  await rejects(call('add',post(),{...alice,expiresAt:0}),'UNAUTHENTICATED');
  for (const input of [post(' '),post('x'.repeat(4001)),post('bad\0'),post('x',{requestId:'short'}),
    ...['owner','authorName','email','authorImageUrl','recipient','importSource','externalId'].map(key => post('x',{[key]:'forged'})),
    post('x',{articleTitle:'a'.repeat(161)}), post('x',{imageIds:['a','a']}),post('x',{imageIds:['a','b','c','d','e']})]) {
    await rejects(call('add',input),'INVALID_INPUT');
  }
  for (const paginationOpts of [{numItems:31,cursor:null},{numItems:20,cursor:'forged'},
    {numItems:20,cursor:null,maximumRowsRead:61},{numItems:20,cursor:null,maximumBytesRead:1_000_001}]) {
    await rejects(call('list',{pathname,paginationOpts}),'INVALID_INPUT');
  }
  assert.equal(count('operation_receipts'),0);
  const body = '<script>unsafe()</script>\n[link](javascript:test)';
  await call('add',post(' '+body+' '),{...alice,imageUrl:'javascript:invalid'});
  const [row] = await list();
  assert.equal(row.body,body);
  assert.equal(row.authorName,alice.username);
  assert.equal(row.authorImageUrl,undefined);
});

test('bounded missing counts block writes; materialized counts are never silently reset', async t => {
  const {sql,call,summary,count} = fixture(t);
  const seed = sql.prepare("INSERT INTO comments(id,creation_time,owner,pathname,author_name,body,created_at) VALUES(?,1,'legacy',?,'X','body',1)");
  for(let n=0;n<501;n++) seed.run('c'+n,pathname);
  await rejects(summary(),'COUNTS_NOT_READY');
  await rejects(call('add',post()),'COUNTS_NOT_READY');
  await rejects(call('setLike',vote()),'COUNTS_NOT_READY');
  for(const table of ['comment_stats','rate_limit_charges','operation_receipts','email_preferences','notifications']) assert.equal(count(table),0);
  sql.prepare("INSERT INTO comment_stats VALUES('legacy-count',1,?,0,0)").run(pathname);
  await rejects(call('remove',{id:'c0'},author),'COUNTS_NOT_READY');
  assert.deepEqual(await summary(),{commentCount:0,likeCount:0});
  sql.prepare('UPDATE comment_stats SET comment_count=501').run();
  await call('add',post());
  assert.deepEqual(await summary(),{commentCount:502,likeCount:0});
  const like = sql.prepare('INSERT INTO article_likes(id,creation_time,pathname,owner) VALUES(?,1,?,?)');
  for(let n=0;n<501;n++) like.run('a'+n,other,'legacy'+n);
  await rejects(summary(other),'COUNTS_NOT_READY');
  await rejects(call('setLike',vote(true,{pathname:other})),'COUNTS_NOT_READY');
});

test('cross-page replies preserve deleted ancestors, redact attachments and reject later replies', async t => {
  const {call,summary,sql,count,one,list} = fixture(t);
  const parentId = await call('add',post('Private parent text'));
  sql.prepare('UPDATE comments SET created_at=1 WHERE id=?').run(parentId);
  const child = await call('add',post('Reply',{parentId}),bob);
  const first = await call('list',{pathname,...paging(1)});
  assert.equal(first.isDone,false);
  assert.equal(first.page[0].id,child);
  assert.deepEqual(first.page[0].replyTo,{id:parentId,authorName:alice.username,deleted:false});
  await rejects(call('list',{pathname,...paging(1,first.continueCursor)},bob),'INVALID_INPUT');
  await rejects(call('list',{pathname:other,...paging(1,first.continueCursor)}),'INVALID_INPUT');
  await rejects(call('remove',{id:parentId},bob),'FORBIDDEN');
  await Promise.all([call('remove',{id:parentId}),call('remove',{id:parentId}),call('remove',{id:parentId},author)]);
  assert.equal(count('rate_limit_charges'),3);
  assert.deepEqual(await summary(),{commentCount:1,likeCount:0});
  const second = await call('list',{pathname,...paging(1,first.continueCursor)});
  assert.equal(second.isDone,true);
  assert.deepEqual(second.page[0],{id:parentId,authorName:'已删除的评论',createdAt:1,deleted:true,body:'',
    canDelete:false,likeCount:0,likedByMe:false,images:[]});
  assert.deepEqual((await list()).find(r => r.id===child).replyTo,{id:parentId,authorName:'已删除的评论',deleted:true});
  assert.doesNotMatch(JSON.stringify(await list()),/Private parent text|Alice|avatar.invalid/);
  assert.equal((await call('listMine',paging())).page.length,0);
  assert.equal((await call('listAdmin',paging(),author)).page.length,1);
  await rejects(call('add',post('late',{parentId}),bob),'INVALID_INPUT');
  assert.equal(one('SELECT count(*) n FROM comments').n,2);
  assert.equal(count('rate_limit_charges'),3);
  await call('remove',{id:child},author);
  assert.deepEqual(await summary(),{commentCount:0,likeCount:0});
});

test('identity and admin pages isolate owners with cursor ties and legacy likes lacking createdAt', async t => {
  const {sql,call} = fixture(t);
  const comment = sql.prepare(`INSERT INTO comments(id,creation_time,owner,pathname,author_name,body,created_at,article_title)
    VALUES(?,2.5,?,?,'Writer',?,1,'Title')`);
  for(let i=0;i<45;i++) comment.run('id'+i,alice.owner,pathname,'🍃'.repeat(300));
  comment.run('other',bob.owner,other,'another account');
  const likes = sql.prepare('INSERT INTO article_likes(id,creation_time,pathname,owner,created_at) VALUES(?,2.5,?,?,?)');
  for(let i=0;i<10;i++) likes.run('like'+i,'/posts/'+i+'/',alice.owner,i<3 ? 5 : null);
  likes.run('other',other,bob.owner,4);
  const pages = async (action,user,limit) => {
    const data = [];
    let cursor = null;
    for (let n=0;n<100;n++) {
      const value = await call(action,paging(limit,cursor),user);
      data.push(...value.page);
      if(value.isDone) return data;
      cursor=value.continueCursor;
    }
    assert.fail('non-terminating cursor');
  };
  const mine = await pages('listMine',alice,7);
  assert.equal(new Set(mine.map(r=>r._id)).size,45);
  assert.doesNotMatch(JSON.stringify(mine),/another account|Writer|owner|issuer|imageIds/);
  const admin = await pages('listAdmin',author,14);
  assert.equal(new Set(admin.map(r=>r.id)).size,46);
  assert.equal(Array.from(admin.find(r=>r.pathname===pathname).summary).length,280);
  assert.doesNotMatch(JSON.stringify(admin),/issuer|owner|email|subject/);
  const personal = await pages('listLikedArticles',alice,2);
  assert.equal(new Set(personal.map(r=>r.pathname)).size,10);
  assert.deepEqual(personal.map(r=>r.createdAt),[5,5,5,2.5,2.5,2.5,2.5,2.5,2.5,2.5]);
  assert.equal(personal[9].title,personal[9].pathname);
  const all = await pages('articleLikes.listAdmin',author,3);
  assert.equal(all.length,11);
  assert.doesNotMatch(JSON.stringify(all),/issuer|owner|userId|authorName/);
  for(const action of ['listAdmin','articleLikes.listAdmin']) await rejects(call(action,paging(),alice),'FORBIDDEN');
  await rejects(call('listMine',{...paging(),owner:bob.owner}),'INVALID_INPUT');
});

test('concurrent and late reaction retries cannot double-debit or recreate a removed vote', async t => {
  const {call,summary,one,count,list} = fixture(t);
  const commentId = await call('add',post());
  for(const [action,extra] of [['setLike',{}],['setCommentLike',{commentId}]]) {
    const start = vote(false,extra);
    const add = vote(true,extra);
    await call(action,start,bob);
    const overlap = await Promise.all(Array.from({length:20},(_,i)=>call(action,i%2 ? add : vote(true,extra),bob)));
    assert.ok(overlap.every(Boolean));
    assert.equal(await call(action,start,bob),true);
    await rejects(call(action,{...add,liked:false},bob),'REQUEST_CONFLICT');
    if(action==='setLike') assert.equal((await summary()).likeCount,1);
    else {
      assert.equal((await list(bob))[0].likedByMe,true);
      assert.equal((await list(alice))[0].likedByMe,false);
      assert.equal((await list(alice))[0].likeCount,1);
    }
    await Promise.all(Array.from({length:12},()=>call(action,vote(false,extra),bob)));
    assert.equal(await call(action,add,bob),false);
  }
  assert.deepEqual(await summary(),{commentCount:1,likeCount:0});
  assert.equal(one("SELECT count(*) n FROM rate_limit_charges WHERE name='likes'").n,4);
  for(const table of ['article_likes','comment_likes']) assert.equal(count(table),0);
  await Promise.allSettled([call('remove',{id:commentId}),call('setCommentLike',vote(true,{commentId}),bob)]);
  assert.equal((await list())[0].likeCount,0);
  assert.equal((await list())[0].deleted,true);
  await rejects(call('setCommentLike',vote(false,{commentId}),bob),'NOT_FOUND');
  assert.equal(one('SELECT like_count FROM comments').like_count,0);
});

test('notification recipients come from the thread; self-replies and author duplicates are suppressed', async t => {
  const {call,sql,count,one,env} = fixture(t,true);
  const first = await call('add',post());
  const notification = id => sql.prepare('SELECT kind,recipient FROM notifications WHERE comment_id=? ORDER BY kind')
    .all(id).map(({kind,recipient})=>[kind,recipient]);
  assert.deepEqual(notification(first),[['new_comment',author.owner]]);
  const own = await call('add',post('self',{parentId:first}));
  assert.deepEqual(notification(own),[['new_comment',author.owner]]);
  const byAuthor = await call('add',post('author',{parentId:first}),author);
  assert.deepEqual(notification(byAuthor),[['comment_reply',alice.owner]]);
  assert.equal(count('outbox'),0);
  sql.exec("UPDATE email_preferences SET enabled=1,comment_reply=1,cached_email='test@example.invalid'");
  env.CLOUDFLARE_EMAIL_ENABLED='true';
  env.SIDE_EFFECTS_ENABLED='true';
  const toAuthor = await call('add',post('answer',{parentId:byAuthor}),bob);
  assert.deepEqual(notification(toAuthor),[['comment_reply',author.owner]]);
  const args=post('reply',{parentId:first});
  const [oneId,twoId] = await Promise.all([call('add',args,bob),call('add',args,bob)]);
  assert.equal(oneId,twoId);
  assert.deepEqual(notification(oneId),[['comment_reply',alice.owner],['new_comment',author.owner]]);
  assert.equal(count('outbox'),2);
  const notice = one("SELECT id FROM notifications WHERE comment_id=? AND kind='comment_reply'",oneId);
  const event = one('SELECT * FROM outbox WHERE resource_id=?',notice.id);
  assert.equal(event.event_key,'comment-reply:'+notice.id);
  assert.doesNotMatch(JSON.stringify(event),/issuer|email|body|reply text|owner|recipient/);
  await rejects(call('add',{...args,body:'changed'},bob),'REQUEST_CONFLICT');
  const third = await call('add',post('self',{parentId:oneId}),bob);
  assert.deepEqual(notification(third),[['new_comment',author.owner]]);
  assert.equal(count('outbox'),2);
  await rejects(call('add',post(),bob),'RATE_LIMITED');
  assert.equal(count('comments'),6);
});

test('an aborted notification or outbox write rolls back the parent, quota, preferences and receipts', async t => {
  const {sql,call,one,count,env,summary} = fixture(t,true);
  const parentId = await call('add',post());
  const initial = one('SELECT * FROM email_preferences WHERE owner=?',alice.owner);
  assert.equal(initial.enabled,0);
  assert.equal(initial.comment_reply,0);
  sql.exec("UPDATE email_preferences SET enabled=1,comment_reply=1");
  env.CLOUDFLARE_EMAIL_ENABLED='true';
  env.SIDE_EFFECTS_ENABLED='true';
  const input = post('reply',{parentId});
  sql.exec("CREATE TRIGGER fault BEFORE INSERT ON outbox BEGIN SELECT RAISE(ABORT,'internal diagnostic'); END");
  await rejects(call('add',input,bob),'UNAVAILABLE');
  for(const table of ['operation_receipts','rate_limit_charges','notifications','email_preferences','comments']) assert.equal(count(table),1);
  assert.deepEqual(await summary(),{commentCount:1,likeCount:0});
  assert.equal(one('SELECT cached_email FROM email_preferences').cached_email,'alice@example.invalid');
  sql.exec('DROP TRIGGER fault');
  await call('add',input,bob);
  assert.equal(count('outbox'),1);
  const prefs = one('SELECT * FROM email_preferences WHERE owner=?',alice.owner);
  assert.equal(prefs.enabled,1);
  assert.equal(prefs.comment_reply,1);
  assert.match(prefs.unsubscribe_token,/^v1\.[a-f0-9]{64}\.[a-f0-9]{24}\.[a-f0-9]{128}$/);
  sql.prepare('UPDATE email_preferences SET enabled=1,comment_reply=1,email_disabled_at=42 WHERE owner=?').run(alice.owner);
  await call('add',post(),{...alice,email:'verified@example.invalid'});
  await call('add',post(),{...alice,email:undefined});
  const after = one('SELECT * FROM email_preferences WHERE owner=?',alice.owner);
  assert.equal(after.enabled,1);
  assert.equal(after.comment_reply,1);
  assert.equal(after.email_disabled_at,42);
  assert.equal(after.cached_email,'verified@example.invalid');
  assert.equal(after.unsubscribe_token,prefs.unsubscribe_token);
});

test('an image-only comment binds ordered private objects once and soft deletion immediately revokes downloads', async t => {
  const {call,env,list,upload,one,count} = fixture(t);
  const image = await upload(), otherImage = await upload();
  const privateId = await upload(alice,'consultation');
  await rejects(call('add',post('',{imageIds:[privateId]})),'INVALID_ATTACHMENT');
  await rejects(call('add',post('',{imageIds:[image]}),bob),'INVALID_ATTACHMENT');
  const draft = post('',{imageIds:[otherImage,image]});
  const [first, second] = await Promise.all([call('add',draft),call('add',draft)]);
  assert.equal(first,second);
  assert.equal(count('comments'),1);
  assert.equal((await call('listMine',paging())).page[0].imageCount,2);
  assert.deepEqual((await list(bob))[0].images.map(i=>i.id),[otherImage,image]);
  await rejects(call('add',{...draft,imageIds:[image,otherImage]}),'REQUEST_CONFLICT');
  const get = () => readAttachment(env.DB,env.ATTACHMENTS,bob,'comment',image);
  assert.equal((await get()).status,200);
  await call('remove',{id:first},author);
  assert.deepEqual((await list())[0].images,[]);
  assert.equal((await get()).status,404);
  assert.equal(one('SELECT state FROM attachment_uploads WHERE id=?',image).state,'retired');
  assert.equal(await call('add',draft),first);
  assert.equal(count('comments'),1);
  assert.equal((await list())[0].deleted,true);
});

test('moderation during an attachment lookup redacts both the image and the cross-page parent', async t => {
  const {call,env,sql,upload} = fixture(t);
  const parentId = await call('add',post('sensitive parent'));
  sql.prepare('UPDATE comments SET created_at=1 WHERE id=?').run(parentId);
  const imageId = await upload(bob);
  const childId = await call('add',post('sensitive child',{parentId,imageIds:[imageId]}),bob);
  const prepare = env.DB.prepare;
  let raced = false;
  env.DB.prepare = query => {
    if (!raced && query.includes('AS position FROM comment_images')) {
      raced = true;
      sql.exec("UPDATE comments SET deleted_at=2,body='',author_name='',image_ids='[]',author_image_url=NULL");
    }
    return prepare(query);
  };
  const {page:[row]} = await call('list',{pathname,...paging(1)});
  assert.equal(raced,true);
  assert.equal(row.id,childId);
  assert.equal(row.deleted,true);
  assert.equal(row.replyTo.deleted,true);
  assert.deepEqual(row.images,[]);
  assert.doesNotMatch(JSON.stringify(row),/Alice|Bob|sensitive|avatar/);
});

test('expired sessions at batch execution roll back receipts and mutations', async t => {
  const {call,count,one} = fixture(t);
  const old = await call('add',post());
  const expiresAt = Date.now() - 1000;
  // Simulate the Worker checking before expiry while SQLite executes later.
  t.mock.method(Date,'now',() => expiresAt-1);
  const pending = {...alice,expiresAt,imageUrl:'https://avatar.invalid/updated'};
  for (const [name,args] of [['add',post()],['setLike',vote()],['setCommentLike',vote(true,{commentId:old})],
    ['remove',{id:old}],['syncMyAuthorImage',{}]]) await rejects(call(name,args,pending),'UNAUTHENTICATED');
  assert.equal(count('comments'),1);
  assert.equal(count('rate_limit_charges'),1);
  assert.equal(count('operation_receipts'),1);
  assert.equal(one('SELECT deleted_at FROM comments').deleted_at,null);
  assert.equal(one('SELECT author_image_url FROM comments').author_image_url,alice.imageUrl);
});

test('avatar sync reads trusted claims, updates only 100 live owned comments and respects the throttle', async t => {
  const {sql,call,one} = fixture(t);
  const seed = sql.prepare(`INSERT INTO comments(id,creation_time,owner,pathname,author_name,body,created_at,deleted_at)
    VALUES(?,1,?,?,'name','body',1,?)`);
  for(let i=0;i<101;i++) seed.run('old'+i,alice.owner,pathname,null);
  seed.run('other-owner',bob.owner,pathname,null);
  seed.run('deleted',alice.owner,pathname,1);
  assert.deepEqual(await call('syncMyAuthorImage',{}, {...alice,imageUrl:'http://unsafe.invalid/img'}),{updated:0});
  assert.deepEqual(await call('syncMyAuthorImage'),{updated:100});
  assert.deepEqual(await call('syncMyAuthorImage',{}, {...alice,imageUrl:'https://other.invalid/avatar'}),{updated:0});
  assert.equal(one('SELECT count(*) n FROM comments WHERE author_image_url=?',alice.imageUrl).n,100);
  assert.equal(one('SELECT count(*) n FROM comments WHERE (owner=? OR deleted_at IS NOT NULL) AND author_image_url IS NOT NULL',bob.owner).n,0);
  assert.equal(one("SELECT count(*) n FROM rate_limit_charges WHERE name='commentAvatarSync'").n,1);
});
