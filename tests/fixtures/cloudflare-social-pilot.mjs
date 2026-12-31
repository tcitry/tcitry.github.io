import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';

const buffers = new WeakMap();
async function version(reader) {
  const deadline = new AbortController();
  let state = buffers.get(reader);
  if (!state) buffers.set(reader, state = { decoder: new TextDecoder(), pending: '' });
  try {
    while (!state.pending.includes('\n\n')) {
      const packet = await Promise.race([reader.read(),delay(5000,null,{signal:deadline.signal})]);
      assert.ok(packet?.value && !packet.done,'Missing social invalidation');
      state.pending += state.decoder.decode(packet.value, { stream: true });
    }
    const end = state.pending.indexOf('\n\n') + 2;
    const frame = state.pending.slice(0, end);
    state.pending = state.pending.slice(end);
    assert.match(frame,/^event: invalidate\ndata: \{"version":\d+\}\n\n$/);
    return JSON.parse(frame.split('data: ')[1]).version;
  } finally { deadline.abort(); }
}

export async function verifySocialPilot({change,dev,origin,fixture,key}) {
  const flags = { BACKEND_WRITES_ENABLED:'true', BOOKMARK_PILOT:'isolated-v1',
    ATTACHMENT_PILOT:'isolated-v1', SOCIAL_PILOT:'isolated-v1', EMAIL_TOKEN_KEY:key };
  const root = origin + '/api/v1/social/';
  const current = {pathname:'/docs/Linux/Golang/00-overview/'};
  const old = {pathname:'/docs/Golang/00-overview/'};
  const page = {paginationOpts:{numItems:10,cursor:null}};
  const headers = (sub,claims = {}) => sub ? { authorization:'Bearer ' + fixture.sign({
    sub, preferred_username:'Synthetic', picture:'https://example.invalid/test.jpg', ...claims,
  }) } : {};
  async function call(action,body,sub='memberA',status=200,claims={},extra={}) {
    const res = await dev().fetch(root + action, {method:'POST',body:JSON.stringify(body),
      headers:{origin,'content-type':'application/json',...headers(sub,claims),...extra}});
    const data = await res.text();
    assert.equal(res.status,status,action + ' unexpected response ' + res.status + ' ' + data.slice(0,66));
    assert.match(res.headers.get('cache-control'),/private, no-store/);
    assert.doesNotMatch(data,/memberA|memberB|synthetic-session|Bearer |eyJhbGci|@example|uploads\/|github:user:/);
    return JSON.parse(data);
  }
  const summary = (status=200) => call('comments.getSummary',current,null,status);
  await summary(404);
  await change({...flags,APP_ENV:'production'});
  await summary(404);
  await change(flags);
  await summary(503);
  const {DB} = await dev().getEnv();
  await DB.prepare("INSERT INTO social_runtime VALUES(1,'isolated-v1')").run();
  assert.deepEqual(await summary(),{commentCount:0,likeCount:0});
  await call('comments.list',{...current,...page},null,401);
  await call('notifications.list',page,null,401);
  await call('comments.listAdmin',page,'memberB',403);
  await call('comments.add',{...old,owner:'x'},'memberA',400);
  await call('comments.list',{...current,...page},'memberA',403,{},{origin:'https://untrusted.invalid'});
  assert.equal((await dev().fetch(root+'events')).status,401);
  const listen = async (sub,session,article) => {
    const res = await dev().fetch(root+'events',{method:article?'POST':'GET',
      headers:{origin,'content-type':'application/json',...headers(sub,{sid:session})},
      body:article?JSON.stringify(article):undefined});
    assert.equal(res.status,200);
    return res.body.getReader();
  };
  async function upload(purpose) {
    const bytes = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==','base64');
    const res = await dev().fetch(origin+'/api/v1/attachments/'+purpose,{method:'POST',
      headers:{origin,...headers('memberA'),'content-type':'image/gif','x-request-id':crypto.randomUUID()},body:bytes});
    assert.equal(res.status,201);
    return (await res.json()).imageId;
  }
  const image = await upload('comment');
  const article = await listen('memberB','article-reader',old);
  const notice = await listen('author','author-reader');
  try {
    const initial = await Promise.all([version(article),version(notice)]);
    const comment = {...current,body:'',requestId:crypto.randomUUID(),imageIds:[image]};
    await call('comments.add',comment,'memberA',422,{preferred_username:null});
    const id = await call('comments.add',comment);
    assert.ok(await version(article)>initial[0]);
    assert.ok(await version(notice)>initial[1]);
    assert.equal(await call('comments.add',comment),id);
    const list = await call('comments.list',{...old,...page},'memberB');
    assert.equal(list.page[0].images[0].id,image);
    assert.equal(list.page[0].id,id);
    const reply = await call('comments.add',{...old,parentId:id,body:'fixture reply',requestId:crypto.randomUUID()},'memberB');
    const like = {...current,liked:true,requestId:crypto.randomUUID()};
    await Promise.all([call('comments.setLike',like),call('comments.setLike',like)]);
    assert.deepEqual(await summary(),{commentCount:2,likeCount:1});
    await call('comments.setCommentLike',{...like,commentId:id,requestId:crypto.randomUUID()},'memberB');
    await call('comments.remove',{id},'memberB',403);
    await call('comments.remove',{id});
    assert.deepEqual(await summary(),{commentCount:1,likeCount:1});
    const first = await call('comments.list',{...current,paginationOpts:{numItems:1,cursor:null}});
    assert.equal(first.page[0].id,reply);
    assert.equal(first.page[0].replyTo.deleted,true);
    const next = await call('comments.list',{...old,paginationOpts:{numItems:1,cursor:first.continueCursor}});
    assert.deepEqual([next.page[0].deleted,next.page[0].body,next.page[0].images],[true,'',[]]);
    assert.equal((await dev().fetch(origin+'/api/v1/attachments/comment/'+image,{headers:headers('memberA')})).status,404);
    assert.equal((await call('notifications.list',page,'author')).page.filter(n => n.target===null).length,1);
    const admin = (await call('comments.listAdmin',page,'author')).page;
    // The harness already contains two comments from the transaction/upgrade probe.
    assert.deepEqual(admin.filter(row=>row.pathname===old.pathname).map(row=>row.id),[reply]);
  } finally { await Promise.all([article.cancel(),notice.cancel()]); }

  const free = {pla:'u:free'};
  const draft = {title:'Sample',content:'private fixture',requestId:crypto.randomUUID(),imageIds:[await upload('consultation')]};
  assert.equal((await call('consultations.start',draft,'memberA',403,free)).code,'PRO_REQUIRED');
  const threadId = await call('consultations.start',draft);
  assert.equal(await call('consultations.start',draft,'memberA',200,free),threadId);
  await call('consultations.start',{...draft,title:'Conflict'},'memberA',409,free);
  const thread = {threadId};
  await call('consultations.getThread',thread,'memberB',404);
  await call('consultations.listMessages',{...thread,...page},null,401);
  await call('consultations.listInbox',page,'memberB',403);
  const message = {...thread,content:'next',requestId:crypto.randomUUID()};
  await call('consultations.send',message,'memberA',403,free);
  const ids = await Promise.all(['reader-1','reader-2'].map(sid=>call('consultations.send',message,'memberA',200,{sid})));
  assert.equal(ids[0],ids[1]);
  assert.equal((await call('consultations.listMessages',{...thread,...page},'memberA',200,free)).page.length,2);
  const drain = async () => {
    for (let i=0;i<100;i++) {
      if (!await DB.prepare('SELECT count(*) AS n FROM social_pending').first('n')) return;
      await delay(30);
    }
    assert.fail('undelivered invalidations');
  };
  await drain();
  const devices = await Promise.all(['device-1','device-2'].map(sid=>listen('memberA',sid)));
  const other = await listen('memberB','unrelated');
  const otherInitial = await version(other);
  try {
    const before = await Promise.all(devices.map(version));
    const reply = await call('consultations.reply',{...thread,content:'answer',requestId:crypto.randomUUID()},'author');
    const after = await Promise.all(devices.map(version));
    assert.ok(after.every((value,i)=>value>before[i]));
    const notes = (await call('notifications.list',page)).page;
    const match = notes.find(n=>n.target?.messageId===reply);
    assert.equal(match.target.threadId,threadId);
    const count = await call('notifications.unreadCount',{});
    await call('notifications.markRead',{id:match._id},'memberB',404);
    await call('notifications.markRead',{id:match._id});
    assert.ok((await Promise.all(devices.map(version))).every((value,i)=>value>after[i]));
    assert.equal(await call('notifications.unreadCount',{},'memberA',200,{sid:'device-2'}),count-1);
    await call('consultations.close',thread,'author');
    await call('consultations.send',{...message,requestId:crypto.randomUUID()},'memberA',409);
    await drain();
    const restored = await listen('memberA','reconnected');
    const foreign = await listen('memberB','still-unrelated');
    assert.ok(await version(restored)>after[0]);
    assert.equal(await version(foreign),otherInitial);
    await restored.cancel();
    await foreign.cancel();
    assert.equal((await call('consultations.getThread',thread,'memberA',200,free)).status,'closed');
  } finally { await Promise.all([...devices,other].map(r=>r.cancel())); }
  await change({...flags,CONSULTATION_ADMIN_TOKEN_IDENTIFIER:''});
  await call('consultations.listInbox',page,'author',403);
  await call('consultations.start',{...draft,requestId:crypto.randomUUID()},'memberA',503);
  assert.equal((await call('notifications.list',page,'author')).page.every(n=>n.target===null),true);
  const refreshed = await dev().getEnv();
  assert.equal(await refreshed.DB.prepare("SELECT count(*) AS n FROM outbox WHERE kind LIKE 'email%'").first('n'),0);
  await change({});
  console.log('Social pilot passed: comment aliases, private consultations, dual sessions, roles, notifications and revocation.');
}
