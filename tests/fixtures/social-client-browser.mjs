import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {chromium} from 'playwright';
import {socialAlias} from './social-client-build.mjs';

const root = fileURLToPath(new URL('../../',import.meta.url));
const bundle = await build({
  absWorkingDir:root,entryPoints:['tests/fixtures/social-client-ui.tsx'],bundle:true,metafile:true,
  plugins:[socialAlias],alias:{'@clerk/react':'./tests/fixtures/services-clerk.tsx'},
  write:false,outfile:'app.js',jsx:'automatic',platform:'browser',format:'esm',logLevel:'silent',
  define:{'process.env.NODE_ENV':'"production"', 'import.meta.env.DEV':'false',
    'import.meta.env.PUBLIC_CLERK_PUBLISHABLE_KEY':'"public-fixture"'},
});
assert.ok(!Object.keys(bundle.metafile.inputs).some(file=>/(^|\/)convex\//.test(file)));
const gif=Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==','base64');
const origin='https://fixture.invalid';
const pathname='/docs/Linux/Golang/00-overview/';
const calls=[],errors=[];
const post={authorName:'读者',createdAt:9,body:'历史父评论',deleted:false,likedByMe:false,
  canDelete:true,likeCount:0,images:[],id:'old-id'};
const reply={...post,id:'child',body:'跨页回复',replyTo:{id:'old-id',authorName:'读者',deleted:false}};
const thread={_id:'thread',title:'私人样例',updatedAt:10,status:'waiting'};
let count=100, read=false, liked=false, image=false, failed=false, membershipError=false;
const submitted=[];
const browser=await chromium.launch({headless:true});
try {
  const page=await browser.newPage({serviceWorkers:'block',viewport:{width:960,height:900}});
  page.setDefaultTimeout(8_000);
  page.on('pageerror',err=>errors.push(err.message));
  await page.route('**/*',async route=>{
    const req=route.request(),url=new URL(req.url());
    if(url.origin!==origin){errors.push('external request');return route.abort();}
    if(url.pathname===pathname)return route.fulfill({contentType:'text/html',
      body:'<!DOCTYPE html><meta charset=utf-8><button id=launcher></button><div id=app data-comment-pathname="'+pathname+'" data-comment-title="合成样例"></div><script type=module src=/app.js></script>'});
    if(url.pathname==='/app.js')return route.fulfill({contentType:'text/javascript',body:bundle.outputFiles.find(f=>f.path.endsWith('.js')).text});
    const name=url.pathname.split('/').pop();
    const auth=(await req.allHeaders()).authorization;
    const ok=json=>route.fulfill({body:JSON.stringify(json),contentType:'application/json'});
    const list=(page,continueCursor='')=>ok({page,isDone:!continueCursor,continueCursor});
    const fail=(code,status)=>route.fulfill({json:{code},status});
    if(name==='comments.getSummary'){
      assert.equal(auth,undefined);
      return ok({commentCount:2,likeCount:Number(liked)});
    }
    if(!auth){errors.push('guest read');return route.abort();}
    if(url.pathname.startsWith('/api/v1/attachments/')){
      if(req.method()==='POST')return ok({imageId:'new-image'});
      return route.fulfill({body:gif,contentType:'image/gif'});
    }
    const args=req.postDataJSON()??{};
    calls.push(name);
    switch(name){
      case 'comments.getMyLike':return ok(liked);
      case 'comments.setLike':liked=args.liked;return ok(liked);
      case 'comments.syncMyAuthorImage':return ok({updated:0});
      case 'comments.list':
        if(args.pathname!==pathname)errors.push('path changed');
        if(args.paginationOpts.cursor)return list([post]);
        return list(image?[{...post,id:'posted',body:'',images:[{id:'new-image',size:gif.length,contentType:'image/gif'}]},reply]:[reply],'next');
      case 'comments.add':
        submitted.push(args);
        if(!failed){failed=true;return fail('UNAVAILABLE',503);}
        image=true;
        return ok('posted');
      case 'comments.listMine':return list([{_id:'old-id',pathname,body:'我的评论回跳',imageCount:0,createdAt:3}]);
      case 'comments.listLikedArticles':case 'articleLikes.listAdmin':return list([{pathname,title:'合成样例',createdAt:9}]);
      case 'comments.listAdmin':return list([{...post,pathname,summary:'历史管理列表',imageCount:0,isReply:false}]);
      case 'consultation-role':return ok({isAdmin:auth.endsWith('admin'),ready:!auth.endsWith('disabled')});
      case 'membership':
        if(auth.endsWith('retry')&&!membershipError)return fail('CLAIMS_UNAVAILABLE',503);
        return ok({configured:true,isPro:!auth.endsWith('free')});
      case 'consultations.getThread':return ok(thread);
      case 'consultations.listMessages':return list([{_id:'message',sender:'author',createdAt:9,content:'私密历史正文',images:[]}]);
      case 'consultations.listInbox':case 'consultations.listThreads':return list([thread]);
      case 'consultations.close':thread.status='closed';return ok(null);
      case 'notifications.unreadCount':return ok(count);
      case 'notifications.list':return list([
        {_id:'note',kind:'consultation_reply',readAt:read?12:null,createdAt:10,target:{kind:'consultation',threadId:'thread',messageId:'message',title:'私人样例'}},
        {_id:'old',kind:'comment_reply',readAt:null,createdAt:9,target:null},
        {_id:'anchor',kind:'comment_reply',readAt:8,createdAt:8,target:{kind:'comment',commentId:'old-id',pathname}},
      ]);
      case 'notifications.markRead':read=true;count=0;return ok(null);
      default:errors.push('unexpected route '+name);return route.abort();
    }
  });
  const show=(user,view)=>page.evaluate(([u,v])=>window.show(u,v),[user,view]);
  const button=name=>page.getByRole('button',{name,exact:true});
  const visible=text=>page.getByText(text,{exact:true}).first().waitFor();
  await page.goto(origin+pathname+'#comment-old-id');
  await visible('登录后发表评论');
  assert.deepEqual(calls,[]);
  await show('first','comments');
  await page.waitForFunction(()=>document.activeElement?.id==='comment-old-id');
  assert.equal(await page.locator('#comment-old-id #comment-child').count(),1);
  await button('喜欢这篇文章').click();
  await page.locator('.blog-comments__like[aria-pressed="true"]').waitFor();
  await page.locator('input[type=file]').setInputFiles({name:'sample.gif',mimeType:'image/gif',buffer:gif});
  await button('发布评论').click();
  await page.getByRole('alert').filter({hasText:'评论未能发布'}).waitFor();
  await button('发布评论').click();
  await visible('评论已发布。');
  await page.locator('#comment-posted img[alt="评论图片 1"]').waitFor();
  assert.deepEqual(submitted[0],submitted[1]);
  assert.deepEqual(submitted[0].imageIds,['new-image']);
  assert.equal(submitted[0].body,'');
  await page.locator('#comment-body [contenteditable=true]').fill('切换前未发布草稿');
  await show('second','comments');
  await page.waitForFunction(()=>document.querySelector('#comment-body [contenteditable=true]')?.textContent==='');
  await show('first','personal');
  await visible('我的评论回跳');
  await page.locator('[data-liked-articles] a').waitFor();
  assert.equal(await page.locator('[data-my-comments] a').getAttribute('href'),pathname+'#comment-old-id');
  await show('admin','admin');
  await page.getByRole('radio',{name:'评论',exact:true}).click();
  await visible('历史管理列表');
  await page.getByRole('radio',{name:'喜欢',exact:true}).click();
  await page.locator('[data-admin-likes] a').waitFor();
  await show('disabled','consult');
  await visible('私人咨询尚未开放。');
  assert.equal(await button('发起咨询').count(),0);
  await show('retry','consult');
  await button('重试').waitFor();
  membershipError=true;
  await button('重试').click();
  await button('发起咨询').waitFor();
  await show('free','consult');
  await button('开通 Pro').waitFor();
  await page.getByRole('button',{name:/私人样例/}).click();
  await visible('私密历史正文');
  await show('first','messages');
  await visible('99+');
  await visible('这条消息已不可查看。');
  assert.equal(await page.locator('[data-notifications] a').getAttribute('href'),pathname+'#comment-old-id');
  await page.getByRole('button',{name:/博主回复了你的咨询/}).click();
  await visible('私密历史正文');
  await page.locator('[data-notification-unread=launcher]').waitFor({state:'detached'});
  assert.ok(read);
  await button('结束咨询').click();
  await visible('这条咨询已结束，对话记录仍然保留。');
  await show(null,'comments');
  await visible('登录后发表评论');
  assert.ok(!(await page.locator('body').textContent()).includes('私密历史正文'));
  assert.deepEqual(errors,[]);
  console.log('Worker UI: linked parent, retry, images, likes, private lists, membership, unread and logout passed.');
} finally {await browser.close();}
