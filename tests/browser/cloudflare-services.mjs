// node tests/browser/cloudflare-services.mjs
// Chromium talks to a loopback origin. Forward each API request (including
// streaming SSE) to the real isolated Worker with a fresh D1, R2 and DO.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {join,relative} from 'node:path';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {chromium} from 'playwright';
import {buildUnifiedConfig,createLocalRegistry} from '../../scripts/cloudflare-environment.mjs';
import {cloudflareClient} from '../../scripts/lib/cloudflare-client.mjs';
import {assertCloudflareScript} from '../../scripts/verify-deployment.mjs';
import {openEmailToken} from '../../worker/lib/email-token.ts';
import {tokens} from '../fixtures/cloudflare-session.mjs';
import {verifyReaderUi} from '../fixtures/cloudflare-reader-browser.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
const pathname='/docs/Linux/Golang/00-overview/';
const origin='https://rehearsal.example.invalid';
const registry=createLocalRegistry();
const issuer=registry.dev.clerkIssuer;
const users=['memberA','memberB','author'];
const signer=tokens(issuer,origin);
const secret=randomBytes(32).toString('hex');
const adapters=cloudflareClient();
const result=await build({
  absWorkingDir:root,entryPoints:['tests/fixtures/rehearsal-services.tsx'],
  alias:{'@clerk/react':'./tests/fixtures/rehearsal-clerk.tsx'},
  plugins:[{name:'worker-client',setup(builder){
    builder.onResolve({filter:/.*/},({path,importer})=>{
      const mapped=adapters.resolveId(path,importer);
      if(mapped) return {path:mapped};
    });
  }}],
  bundle:true,write:false,metafile:true,platform:'browser',format:'esm',jsx:'automatic',
  outfile:'services.js',logLevel:'error',
  define:{'import.meta.env.DEV':'false','process.env.NODE_ENV':'"production"',
    'import.meta.env.PUBLIC_CLERK_PUBLISHABLE_KEY':'"fixture-only"'},
});
const js=result.outputFiles.find(f=>f.path.endsWith('.js')).text;
assertCloudflareScript(js,'services');
for(const path of Object.keys(result.metafile.inputs)) assert.doesNotMatch(path,/(?:^|\/)(?:convex|@convex-dev)\//);
const html=comments=>`<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="referrer" content="no-referrer"><meta name="viewport" content="width=device-width, initial-scale=1">
<style>[role="tooltip"]{pointer-events:none}</style><body><main><div class="book-page"><article class="markdown"><p>高亮示例文本</p><p>笔记示例文本</p></article></div></main>
<div data-blog-chat-widget data-reader-pathname="${pathname}" data-reader-title="合成阅读样例 1">
  <div data-selection-tools hidden>
    <button data-selection-action="highlight">高亮</button><button data-selection-action="note">写笔记</button>
  </div><button data-chat-launcher>助手</button>
</div>
<div id="app" data-pagefind-ignore></div>
${comments?`<section id="comments" data-convex-comments data-pagefind-ignore data-comment-pathname="${pathname}"
  data-comment-title="合成阅读样例 1" data-comment-bookmarkable="true">
  <div data-comments-placeholder><p role="status" data-comments-load-status>读取中</p>
  <button data-comments-retry hidden>重试</button><button data-comments-refresh hidden>刷新</button></div>
  <div data-comments-mount hidden></div></section>`:''}
<script type="module" src="/services.js"></script></body></html>`;

const failures=[],calls=[],events=[];
let browser,server,harness,base,worker;
const directory=join(root,'.generated');
await mkdir(directory,{recursive:true});
const dir=await mkdtemp(join(directory,'browser-local-'));
async function startWorker(){
  for(const name of Object.keys(process.env)) if(/^(?:CONVEX_|PUBLIC_CONVEX_|CLERK_|CLOUDFLARE_|CF_|PREVIEW_)/.test(name)) delete process.env[name];
  Object.assign(process.env,{CI:'1',WRANGLER_SEND_METRICS:'false',CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV:'false',WRANGLER_LOG_PATH:join(dir,'test.log')});
  const {createTestHarness}=await import('wrangler');
  const config=buildUnifiedConfig('dev',registry);
  const assetsDir=join(dir,'assets');
  await mkdir(join(assetsDir,'404'),{recursive:true});
  await mkdir(join(assetsDir,'email/unsubscribe'),{recursive:true});
  await writeFile(join(assetsDir,'index.html'),'<!doctype html><title>Home</title><h1>Unified</h1>');
  await writeFile(join(assetsDir,'404/index.html'),'<!doctype html><title>404</title>Missing');
  await writeFile(join(assetsDir,'email/unsubscribe/index.html'),'<!doctype html><title>Unsubscribe</title>退订');
  await writeFile(join(assetsDir,'route-redirects.json'),JSON.stringify({'/old-service':'/'}));
  await writeFile(join(assetsDir,'route-retirements.json'),JSON.stringify({'/retired/':410}));
  const entryPath=join(dir,'unified-entry.ts');
  await writeFile(entryPath,`
    import redirects from './assets/route-redirects.json';
    import retirements from './assets/route-retirements.json';
    import { handleBackendFetch, handleBackendQueue, handleBackendScheduled } from ${JSON.stringify(relative(dir,join(root,'worker/lib/backend-handler.ts')))};
    import { handleSiteRequest } from ${JSON.stringify(relative(dir,join(root,'worker/lib/site-router.ts')))};
    export { ChatSession } from ${JSON.stringify(relative(dir,join(root,'worker/chat/session.ts')))};
    export { RealtimeRoom } from ${JSON.stringify(relative(dir,join(root,'worker/lib/bookmark-room.ts')))};
    export default {
      fetch(req, env, ctx) {
        return handleSiteRequest(req, env, ctx, { redirects, retirements, unified: true, invokeBackend: handleBackendFetch });
      },
      queue: handleBackendQueue,
      scheduled: handleBackendScheduled,
    };
  `);
  config.main='./unified-entry.ts';
  config.assets.directory='./assets';
  config.d1_databases[0].migrations_dir=relative(dir,join(root,'migrations'));
  const configPath=join(dir,'local.json');
  await writeFile(configPath,JSON.stringify(config),{mode:0o600,flag:'wx'});
  const vars={SITE_ORIGIN:origin,BLOG_SITE_ORIGIN:origin,CLERK_JWT_KEY:signer.key,CLERK_PRO_PLAN_SLUG:'pro',
    CONSULTATION_ADMIN_TOKEN_IDENTIFIER:issuer+'|author',
    BACKEND_READS_ENABLED:'true',BACKEND_WRITES_ENABLED:'true',BOOKMARK_PILOT:'isolated-v1',
    SOCIAL_PILOT:'isolated-v1',ATTACHMENT_PILOT:'isolated-v1',EMAIL_TARGET:'isolated-v1',EMAIL_TOKEN_KEY:secret};
  harness=createTestHarness({root:dir,workers:[{configPath,vars}]});
  await harness.listen();
  worker=harness.getWorker(registry.dev.worker);
  await worker.applyD1Migrations('DB');
  assert.equal((await worker.fetch(origin+'/old-service',{redirect:'manual'})).status,301);
  assert.equal((await worker.fetch(origin+'/retired/',{redirect:'manual'})).status,410);
  assert.equal((await worker.fetch(origin+'/agents/chat-session/test')).status,404);
  const {DB}=await worker.getEnv();
  await DB.batch([
    DB.prepare("INSERT INTO backend_environment VALUES (1,'dev')"),
    DB.prepare("INSERT INTO social_runtime VALUES(1,'isolated-v1')"),
    DB.prepare("INSERT INTO email_runtime VALUES(1,'active',1)"),
    ...users.map(id=>DB.prepare("INSERT INTO identity_map VALUES(?,?,?,'import',0)").bind(issuer,id,issuer+'|'+id)),
  ]);
  return DB;
}

async function serve(req,res) {
  const url=new URL(req.url,base);
  const path=url.pathname;
  assert.equal(url.origin,base);
  assert.equal(req.headers.host,new URL(base).host);
  res.setHeader('cache-control','no-store');
  if(path===pathname||path==='/email/unsubscribe/'){
    res.setHeader('content-type','text/html; charset=utf-8');
    return res.end(html(url.searchParams.has('comments')));
  }
  if(path==='/services.js'){
    res.setHeader('content-type','text/javascript');
    return res.end(js);
  }
  if(path==='/favicon.ico'){res.statusCode=204;return res.end();}
  if(!path.startsWith('/api/v1/')) throw Error('unexpected path');
  assert.equal(url.search,'');
  assert.equal(req.headers.cookie,undefined);
  assert.ok(!req.headers.referer?.includes('token='));
  assert.equal(req.headers['sec-fetch-site'],'same-origin');
  const headers=new Headers();
  // A loopback reverse proxy substitutes the harness TLS origin, after
  // verifying exactly what the browser sent. It never supplies credentials.
  if(req.method!=='GET'||req.headers.origin){
    assert.equal(req.headers.origin,base);headers.set('origin',origin);
  }
  for(const name of ['authorization','content-type','accept','x-request-id','sec-fetch-site'])
    if(req.headers[name]) headers.set(name,req.headers[name]);
  const chunks=[];
  for await (const chunk of req) chunks.push(chunk);
  const reply=await worker.fetch(origin+path,{method:req.method,headers,
    body:chunks.length?Buffer.concat(chunks):undefined});
  calls.push({path,status:reply.status,private:headers.has('authorization')});
  res.statusCode=reply.status;
  for(const h of ['cache-control','content-type','content-disposition'])
    if(reply.headers.has(h))res.setHeader(h,reply.headers.get(h));
  if(!reply.body) return res.end();
  const reader=reply.body.getReader();
  const close=()=>{void reader.cancel().catch(()=>{});};
  if(res.destroyed){close();return;}
  res.on('close',close);
  try {
    while(!res.destroyed) {
      const {done,value}=await reader.read();
      if(done)break;
      if(path.endsWith('/events')) events.push({path,frame:new TextDecoder().decode(value)});
      res.write(value);
    }
  } finally {res.off('close',close);res.end();}
}

async function tab(mobile=false){
  const page=await browser.newPage({viewport:mobile?{width:390,height:844}:{width:1280,height:900},isMobile:mobile,hasTouch:mobile,serviceWorkers:'block',reducedMotion:'reduce'});
  page.setDefaultTimeout(8000);
  page.on('pageerror',e=>failures.push(e.name));
  await page.route('**/*',route=>{
    if(new URL(route.request().url()).origin===base)return route.continue();
    failures.push('external network');return route.abort();
  });
  await page.routeWebSocket('**/*',ws=>{failures.push('unexpected socket');ws.close();});
  await page.exposeFunction('testToken',(sub,sid)=>{
    assert.ok(users.includes(sub));
    return signer.sign({sub,sid,aud:'blog-api-dev',preferred_username:sub,pla:sub==='memberB'?'u:free':'u:pro',
      email:sub+'@example.invalid',email_verified:true});
  });
  return page;
}
const button=(p,name)=>p.getByRole('button',{name,exact:true});
const visible=(p,text)=>p.getByText(text,{exact:true}).first().waitFor();
const switchTo=(p,id)=>p.evaluate(id=>window.switchAccount(id),id);
const open=(p,view)=>p.evaluate(view=>window.openPanel(view),view);

try {
  const DB=await startWorker();
  server=createServer((req,res)=>serve(req,res).catch(e=>{
    failures.push(req.method+' '+new URL(req.url,base).pathname.split('/').slice(0,4).join('/')+' '+e.name);
    res.statusCode=500; res.end();
  }));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  base='http://127.0.0.1:'+server.address().port;
  browser=await chromium.launch({headless:true});
  await exercise(DB);
  assert.deepEqual(failures,[]);
} catch(e){
  console.error('Failed requests',calls.filter(x=>x.status>=400).map(x=>[x.path.split('/').slice(0,5).join('/'),x.status]),failures);
  throw e;
} finally {
  await browser?.close();
  server?.closeAllConnections();
  if(server) await new Promise(resolve=>server.close(resolve));
  await harness?.close();
  await rm(dir,{force:true,recursive:true,maxRetries:3});
}

async function exercise(DB){
  const p=await tab();
  await p.goto(base+pathname+'?comments=1#comment-fixture');
  await visible(p,'登录后发表评论');
  assert.equal(await p.locator('[data-comments-loaded=true]').count(),1);
  assert.deepEqual(calls.map(c=>[c.path,c.private]),[['/api/v1/social/comments.getSummary',false]]);
  await p.locator('#app').getByRole('button',{name:'登录 / 注册'}).click();
  const login=await p.evaluate(()=>window.requestedLogin);
  assert.equal(login.mode,'modal');
  assert.equal(login.oauthFlow,'redirect');
  assert.equal(login.forceRedirectUrl,p.url());
  assert.equal(login.signUpForceRedirectUrl,p.url());
  // A loaded but pending Clerk account cannot act as an authenticated
  // session. Retry must not create any writes, even on a separate React root.
  await p.evaluate(()=>window.switchAccount('memberA','pending'));
  for (const id of ['#comments','#app']) {
    const panel=p.locator(id);
    await panel.getByRole('alert').filter({hasText:'登录状态暂时无法同步'}).waitFor();
    await button(panel,'重试').click();
    await panel.getByRole('alert').filter({hasText:'登录状态暂时无法同步'}).waitFor();
  }
  assert.ok(!calls.some(c=>c.private));
  await switchTo(p,'memberA');
  await button(p,'Pro 会员 · 管理订阅').click();
  assert.equal(await p.evaluate(()=>window.requestedProfile.__experimental_startPath),'/billing');
  await p.locator('[data-article-bookmark][aria-pressed="false"]:enabled').click();
  await p.locator('[data-article-bookmark][aria-pressed="true"]').waitFor();
  await button(p,'喜欢这篇文章').click();
  await p.locator('.blog-comments__like[aria-pressed="true"]').waitFor();
  await p.locator('#comment-body [contenteditable=true]').fill('合成评论');
  await button(p,'发布评论').click();
  await visible(p,'评论已发布。');
  await visible(p,'合成评论');
  await p.locator('#comment-body [contenteditable=true]').fill('未发布私密内容');
  await switchTo(p,'memberB');
  await button(p,'未开通 Pro 会员 · 管理订阅').waitFor();
  await p.locator('[data-article-bookmark][aria-pressed="false"]:enabled').waitFor();
  await p.waitForFunction(()=>document.querySelector('#comment-body [contenteditable=true]')?.textContent==='');
  await switchTo(p,null);
  await visible(p,'登录后发表评论');
  assert.ok(!(await p.locator('body').textContent()).includes('合成评论'));
  console.log('Guest summary, Clerk redirect, account, bookmark, like, comment passed.');
  assert.ok(!await p.evaluate(()=>window.invalidTemplate));
  await p.goto(base+pathname);
  await switchTo(p,'memberA');
  await open(p,'reader');
  await p.waitForFunction(()=>window.showReader && window.fixture);
  await verifyReaderUi(p,0,label=>console.log('Reader',label));
  await switchTo(p,'memberB');
  await open(p,'account');
  await button(p,'未开通 Pro 会员 · 管理订阅').waitFor();

  await open(p,'consult');
  await button(p,'开通 Pro').waitFor();
  await visible(p,'还没有私人咨询。可以从一个具体问题开始。');
  await switchTo(p,'memberA');
  await button(p,'发起咨询').click();
  await p.getByLabel('咨询主题').fill('仅本人可见');
  await p.getByLabel('问题与背景').fill('私密内容');
  const gif=Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==','base64');
  await p.locator('input[type=file]').setInputFiles({name:'sample.gif',mimeType:'image/gif',buffer:gif});
  await button(p,'发起咨询').click();
  await visible(p,'私密内容');
  await p.locator('img[alt="咨询图片 1"]').waitFor();
  assert.equal(await p.locator('[data-consultations-panel][data-sentry-mask][data-pagefind-ignore]').count(),1);

  const mobile=await tab(true);
  await mobile.goto(base+pathname);
  await switchTo(mobile,'author');
  await open(mobile,'admin');
  await mobile.getByRole('button',{name:/仅本人可见/}).click();
  await visible(mobile,'私密内容');
  await mobile.locator('img[alt="咨询图片 1"]').waitFor();
  await mobile.getByLabel('回复会员').fill('合成管理回复');
  const before=events.length;
  await button(mobile,'发送回复').click();
  await visible(p,'合成管理回复');
  assert.ok(events.slice(before).some(e=>e.path.endsWith('social/events')&&e.frame.includes('event: invalidate')));
  await open(p,'inbox');
  await p.getByRole('button',{name:/博主回复了你的咨询/}).click();
  await visible(p,'合成管理回复');
  assert.equal(await DB.prepare("SELECT count(*) AS n FROM notifications WHERE kind='consultation_reply' AND read_at IS NOT NULL").first('n'),1);
  await button(mobile,'结束咨询').click();
  await visible(p,'这条咨询已结束，对话记录仍然保留。');
  await mobile.getByRole('radio',{name:'评论',exact:true}).click();
  await visible(mobile,'合成评论');
  await mobile.getByRole('radio',{name:'喜欢',exact:true}).click();
  await mobile.locator('[data-admin-likes] a').waitFor();
  await open(mobile,'email');
  await visible(mobile,'新评论');
  await switchTo(mobile,'memberB');
  await button(mobile,'全部关闭').waitFor();
  assert.equal(await mobile.getByText('新评论',{exact:true}).count(),0);

  await open(p,'account');
  await switchTo(p,'memberB');
  await button(p,'未开通 Pro 会员 · 管理订阅').waitFor();
  await open(p,'consult');
  await visible(p,'还没有私人咨询。可以从一个具体问题开始。');
  assert.doesNotMatch(await p.locator('body').textContent(),/私密内容|仅本人可见|合成管理回复/);
  const threadId=await DB.prepare('SELECT id FROM consultation_threads').first('id');
  const imageId=await DB.prepare('SELECT id FROM comment_images').first('id');
  const statuses=await p.evaluate(async ([threadId,imageId])=>{
    const request=async(path,value)=>{
      const token=await window.testToken('memberB',crypto.randomUUID());
      const res=await fetch('/api/v1/'+path,{method:value?'POST':'GET',
        headers:{authorization:'Bearer '+token,'content-type':'application/json'},
        body:value && JSON.stringify(value)});
      if((await res.text()).includes('私密内容'))throw Error('leaked consultation');
      return res.status;
    };
    return [
      await request('social/consultations.getThread',{threadId}),
      await request('social/consultations.listInbox',{paginationOpts:{cursor:null,numItems:10}}),
      await request('attachments/consultation/'+imageId),
    ];
  },[threadId,imageId]);
  assert.deepEqual(statuses,[404,403,404]);
  console.log('Mobile admin, private attachments, live SSE, notifications and access checks passed.');
  await open(p,'email');
  await switchTo(p,'memberA');
  await button(p,'全部关闭').click();
  await visible(p,'已保存邮件通知设置。');
  const owner=issuer+'|memberA';
  const getProfile=()=>DB.prepare('SELECT enabled,comment_reply,unsubscribe_token FROM email_preferences WHERE owner=?').bind(owner).first();
  assert.equal((await getProfile()).enabled,0);
  const switchSetting=async label=>{
    const saved=p.waitForResponse(r=>r.url().endsWith('/email/updateMine') && r.status()===200);
    await p.locator('[data-slot=switch]').filter({hasText:label}).click();
    await saved;
  };
  await switchSetting('启用邮件通知');
  await switchSetting('评论回复');
  const profile=await getProfile();
  assert.equal(profile.comment_reply,1);
  const token=await openEmailToken({EMAIL_TOKEN_KEY:secret},owner,profile.unsubscribe_token);
  await mobile.goto(base+'/email/unsubscribe/?token='+encodeURIComponent(token)+'&category=commentReply');
  await button(mobile,'确认退订「评论回复」').waitFor();
  assert.equal(new URL(mobile.url()).search,'');
  assert.equal((await getProfile()).comment_reply,1);
  await button(mobile,'确认退订「评论回复」').click();
  await visible(mobile,'已退订「评论回复」邮件。');
  assert.equal((await getProfile()).comment_reply,0);
  assert.equal(await DB.prepare('SELECT count(*) AS n FROM email_send_log').first('n'),0);
  assert.ok(!calls.some(c=>c.path.endsWith('ByToken') && c.private));
  assert.ok(events.every(e=>!(/私密|memberA|memberB|合成|Bearer|eyJ/).test(e.frame)));
  for(const x of [p,mobile])assert.ok(!await x.evaluate(()=>window.invalidTemplate));
  console.log('Email settings, explicit guest unsubscribe, and disabled delivery passed.');
}
