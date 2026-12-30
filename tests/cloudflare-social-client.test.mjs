import assert from 'node:assert/strict';
import {setImmediate as tick} from 'node:timers/promises';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {socialAlias} from './fixtures/social-client-build.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const runtime = await build({
  stdin: {resolveDir: root, contents: `
    export {createWorkerSocial} from './src/components/social/worker-social';
    export {createWorkerSession} from './src/components/auth/worker-session';
    export {saveClerkUsername,isUsernameUnavailableError} from './src/components/comments/comment-username';
  `},
  plugins: [socialAlias], platform: 'node', format: 'esm', bundle: true, write: false,
});
const {createWorkerSocial,createWorkerSession,saveClerkUsername,isUsernameUnavailableError} =
  await import('data:text/javascript;base64,' + Buffer.from(runtime.outputFiles[0].text).toString('base64'));

test('isolated social panels, comments, notifications, membership and previews do not include a legacy runtime', async () => {
  const bundle = await build({
    entryPoints: ['chat/LauncherUnread','chat/AdminPanel','chat/NotificationsPanel','comments/CommentsRoot',
      'reader/MyCommentsPanel','reader/LikedArticlesPanel','consultations/ConsultationsPanel']
      .map(name => root + 'src/components/' + name + '.tsx'),
    bundle:true, write:false, platform:'browser', outdir:'test', metafile:true, packages:'external', logLevel:'silent',
    jsx:'automatic', format:'esm', plugins:[socialAlias],
  });
  const inputs = Object.keys(bundle.metafile.inputs);
  assert.ok(inputs.some(path => path.endsWith('worker-social-hooks.tsx')));
  assert.ok(inputs.some(path => path.endsWith('worker-attachment-hooks.tsx')));
  assert.ok(inputs.some(path => path.endsWith('worker-reader-hooks.tsx')));
  assert.ok(inputs.every(path => !/(^|\/)convex\//.test(path)));
  for (const {imports} of Object.values(bundle.metafile.outputs)) {
    assert.ok(imports.every(entry => !entry.path.startsWith('convex/')));
  }
});

const page = (rows, cursor = '') => ({page:rows, isDone:!cursor, continueCursor:cursor});
const thread = {title:'test',status:'waiting',_id:'one',updatedAt:5};
const post = id => ({id,authorName:'reader',body:'body',createdAt:1,images:[],deleted:false,
  canDelete:false,likedByMe:false,likeCount:0});
const json = (data, status = 200) => Response.json(data,{status});
const path = {pathname:'/old/'};

function setup(t, handle) {
  const streams = [];
  const operations = [];
  const session = createWorkerSession({
    current: () => ({userId:'first',sessionId:'session'}),getToken:async () => 'fixture',
  }, async (url, init) => {
    const name = url.split('/').pop();
    const args = init.body ? JSON.parse(init.body) : {};
    if (name === 'events') {
      const body = new ReadableStream({
        start(stream) { streams.push({scope:args.pathname ?? 'account',stream,signal:init.signal}); },
      });
      return new Response(body,{headers:{'content-type':'text/event-stream'}});
    }
    operations.push({name,args});
    return handle(name,args,init.signal);
  });
  const client = createWorkerSocial(session);
  t.after(() => session.close());
  const emit = (scope, version, index = 0) => {
    const entry = streams.filter(entry => entry.scope === scope)[index];
    const encoded = new TextEncoder().encode('event: invalidate\ndata: '+JSON.stringify({version})+'\n\n');
    entry.stream.enqueue(encoded.slice(0,9));
    entry.stream.enqueue(encoded.slice(9));
  };
  return {client,session,operations,streams,emit};
}

test('guest polling only reads aggregate counts, never opens a private subscription', async t => {
  const calls=[];
  let unavailable=false;
  t.mock.method(globalThis,'fetch',async (url,init) => {
    calls.push({url,init});
    return unavailable?json({code:'UNAVAILABLE'},503):json({commentCount:7,likeCount:2});
  });
  const client=createWorkerSocial(null);
  t.after(client.close);
  const summary=client.resource('comments.getSummary',path);
  const off=summary.subscribe(()=>{});
  await tick();
  assert.deepEqual(summary.getSnapshot().results,[{commentCount:7,likeCount:2}]);
  assert.throws(()=>client.resource('comments.list',path,20),/UNAUTHENTICATED/);
  assert.throws(()=>client.resource('notifications.unreadCount',{}),/UNAUTHENTICATED/);
  await assert.rejects(client.mutation('comments.add')({...path,body:'x'}),/UNAUTHENTICATED/);
  assert.equal(calls.length,1);
  assert.equal(calls[0].url,'/api/v1/social/comments.getSummary');
  assert.equal(calls[0].init.credentials,'omit');
  assert.ok(!calls[0].init.headers.authorization);
  unavailable=true;
  summary.refresh();
  await tick();
  assert.deepEqual(summary.getSnapshot().results,[{commentCount:7,likeCount:2}]);
  off();
  assert.deepEqual(summary.getSnapshot().results,[]);
});

test('same session shares channels, rewalks the loaded reply pages and ignores stale invalidations', async t => {
  let changed = false;
  const {client,streams,operations,emit} = setup(t,(name,args) => {
    if (name==='notifications.unreadCount') return json(changed?1:0);
    if (name==='consultations.listThreads') return json(page([thread]));
    if (name==='comments.getMyLike') return json(changed);
    if (!args.paginationOpts.cursor) return json(page([post(changed?'new':'reply')],changed?'fresh':'initial'));
    return json(page([post(args.paginationOpts.cursor==='fresh'?'reply':'parent')]));
  });
  const list=client.resource('comments.list',path,1);
  assert.equal(client.resource('comments.list',path,1),list);
  const bell=client.resource('notifications.unreadCount',{});
  const subscriptions=[list,bell,bell,client.resource('comments.getMyLike',path),
    client.resource('consultations.listThreads',{},20)].map(view=>view.subscribe(()=>{}));
  await tick();
  assert.deepEqual(streams.map(s=>s.scope).sort(),['/old/','account']);
  list.loadMore(1);
  await tick();
  assert.deepEqual(list.getSnapshot().results.map(item=>item.id),['reply','parent']);
  changed=true;
  emit('/old/',3);
  await tick();
  assert.deepEqual(list.getSnapshot().results.map(item=>item.id),['new','reply']);
  assert.deepEqual(bell.getSnapshot().results,[0]);
  const before=operations.length;
  emit('/old/',1);
  emit('/old/',3);
  await tick();
  assert.equal(operations.length,before);
  emit('account',1);
  await tick();
  assert.deepEqual(bell.getSnapshot().results,[1]);
  subscriptions.forEach(off=>off());
  assert.ok(streams.every(s=>s.signal.aborted));
  assert.deepEqual(list.getSnapshot().results,[]);
});

test('disconnect recovers on the first frame even after a version reset; revoked content disappears', async t => {
  let authorized=true;
  const {client,streams,emit,operations} = setup(t,()=>authorized?json(thread):json({code:'NOT_FOUND'},404));
  const view=client.resource('consultations.getThread',{threadId:'one'});
  view.subscribe(()=>{});
  await tick();
  emit('account',42);
  await tick();
  assert.equal(view.getSnapshot().results[0].title,'test');
  streams[0].stream.close();
  for (let i=0;i<80 && streams.length<2;i++) await new Promise(resolve=>setTimeout(resolve,20));
  assert.equal(streams.length,2);
  authorized=false;
  emit('account',0,1);
  await tick();
  assert.equal(operations.length,3);
  assert.deepEqual(view.getSnapshot().results,[]);
  assert.equal(view.getSnapshot().failed,true);
});

test('logout clears active subscriptions synchronously, including an in-flight load-more response', async t => {
  const delayed=Promise.withResolvers();
  const {client,session,streams}=setup(t,(_,args)=>args.paginationOpts.cursor?delayed.promise:json(page([post('one')],'next')));
  const view=client.resource('comments.list',path,1);
  view.subscribe(()=>{});
  await tick();
  view.loadMore(1);
  await tick();
  session.close();
  assert.deepEqual(view.getSnapshot().results,[]);
  delayed.resolve(json(page([post('other')])));
  await tick();
  assert.deepEqual(view.getSnapshot().results,[]);
  assert.ok(streams[0].signal.aborted);
});

test('membership and role checks abort at 15 seconds, retry cleanly and never accept a late grant', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const attempts=[];
  const {client}=setup(t,(name,_,signal)=>{
    const response=Promise.withResolvers();
    attempts.push({name,signal,response});
    return response.promise;
  });
  const role=client.resource('membership.getConsultationRole',{});
  const plan=client.resource('membership.getMyMembership',{});
  const stop=[role,plan].map(view=>view.subscribe(()=>{}));
  await tick();
  assert.deepEqual(attempts.map(a=>a.name),['consultation-role','membership']);
  t.mock.timers.tick(14999);
  assert.ok(attempts.every(a=>!a.signal.aborted));
  t.mock.timers.tick(1);
  assert.ok(attempts.every(a=>a.signal.aborted));
  for (const view of [role,plan]) {
    assert.equal(view.getSnapshot().failed,true);
    assert.deepEqual(view.getSnapshot().results,[]);
    view.refresh();
  }
  await tick();
  attempts[2].response.resolve(json({ready:false,isAdmin:false}));
  attempts[3].response.resolve(json({configured:true,isPro:false}));
  await tick();
  attempts[0].response.resolve(json({ready:true,isAdmin:true}));
  attempts[1].response.resolve(json({configured:true,isPro:true}));
  await tick();
  assert.deepEqual(role.getSnapshot().results,[{ready:false,isAdmin:false}]);
  assert.deepEqual(plan.getSnapshot().results,[{configured:true,isPro:false}]);
  role.refresh();
  plan.refresh();
  await tick();
  stop.forEach(off=>off());
  assert.equal(attempts.length,6);
  assert.ok(attempts.slice(4).every(a=>a.signal.aborted));
});

test('two successful posts with identical content are separate requests, even from the same editor', async t => {
  const {client,operations}=setup(t,()=>json('receipt-'+operations.length));
  const add=client.mutation('comments.add');
  const draft={...path,body:'same'};
  assert.equal(await add(draft),'receipt-1');
  assert.equal(await add(draft),'receipt-2');
  assert.notEqual(operations[0].args.requestId,operations[1].args.requestId);
});

test('comment and like retries bind request IDs to the unchanged intent; the Worker refresh never uses a legacy template', async t => {
  const {client,operations}=setup(t, (name,args) => {
    if (args.body==='username') return json({code:'USERNAME_UNAVAILABLE'},422);
    if (name==='consultations.send') return json({code:'PRO_REQUIRED'},403);
    if (operations.length%2) throw Error('transport detail');
    return json(name==='comments.add'?'new-id':args.liked);
  });
  for (const [name,input] of [['comments.add',{...path,body:'',imageIds:['b','a']}],
    ['comments.setLike',{...path,liked:true}],['comments.setCommentLike',{...path,commentId:'comment',liked:true}]]) {
    const write=client.mutation(name);
    await assert.rejects(write(input),/UNAVAILABLE/);
    await write(input);
    const first=operations.at(-1).args.requestId;
    assert.equal(first,operations.at(-2).args.requestId);
    assert.ok(first.length>=16);
    await assert.rejects(write(input),/UNAVAILABLE/);
    await write(name==='comments.add'?{...input,imageIds:['a','b']}:{...input,liked:false});
    assert.notEqual(operations.at(-2).args.requestId,first);
    assert.notEqual(operations.at(-1).args.requestId,operations.at(-2).args.requestId);
  }
  await assert.rejects(client.mutation('comments.add')({...path,body:'username'}),isUsernameUnavailableError);
  const calls=[];
  await saveClerkUsername({username:'reader',user:{update:async value=>calls.push(value)},
    getToken:async opts=>calls.push(opts),reloadSession:async()=>calls.push('reload')});
  assert.deepEqual(calls,[{username:'reader'},'reload',{skipCache:true}]);
  await assert.rejects(client.mutation('consultations.send')({threadId:'one',content:'x',requestId:'request'}),
    error=>error.data.code==='PRO_REQUIRED');
  assert.equal(operations.at(-1).args.requestId,'request');
});

test('a confirmed retry after another device unlikes settles the old intent and releases its ID', async t => {
  const {client,operations}=setup(t, () => {
    if (operations.length % 3 === 1) throw Error('lost response');
    return json(operations.length % 3 === 0);
  });
  for (const name of ['comments.setLike','comments.setCommentLike']) {
    const write = client.mutation(name);
    const input = {...path,liked:true,...(name==='comments.setCommentLike' && {commentId:'comment'})};
    await assert.rejects(write(input), /UNAVAILABLE/);
    assert.equal(await write(input), false);
    assert.equal(operations.at(-1).args.requestId, operations.at(-2).args.requestId);
    assert.equal(await write(input), true);
    assert.notEqual(operations.at(-1).args.requestId, operations.at(-2).args.requestId);
  }
});

test('unsafe paths, stale deleted bodies and a repeated cursor fail closed', async t => {
  const {client}=setup(t,(name,args)=>{
    if (name==='notifications.list') return json(page([{_id:'n',kind:'new_comment',createdAt:1,readAt:null,
      target:{kind:'comment',pathname:'//remote.invalid/path/',commentId:'a'}}]));
    if (args.pathname==='/deleted/') return json(page([{...post('a'),deleted:true}]));
    return json(page([post('a')],'cycle'));
  });
  const feed=client.resource('notifications.list',{},20);
  const deleted=client.resource('comments.list',{pathname:'/deleted/'},20);
  const cycle=client.resource('comments.list',path,1);
  [feed,deleted,cycle].forEach(view=>view.subscribe(()=>{}));
  await tick();
  cycle.loadMore(1);
  await tick();
  for (const view of [feed,deleted,cycle]) {
    assert.equal(view.getSnapshot().failed,true);
    assert.deepEqual(view.getSnapshot().results,[]);
  }
});
