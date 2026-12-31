// node tests/browser/cloudflare-chat-rehearsal.mjs
// Disposable Chromium profiles, a synthetic Clerk session signed for workerd,
// and the same UI and HTTP adapter as a Cloudflare build. No account access.
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import tailwind from '@tailwindcss/vite';
import {build as bundle} from 'esbuild';
import {build} from 'vite';
import {chromium} from 'playwright';
import {cloudflareClient} from '../../scripts/lib/cloudflare-client.mjs';
import {assertCloudflareScript} from '../../scripts/verify-deployment.mjs';
import {chatArchive,importChat} from '../../scripts/snapshot/chat-import.mjs';
import {historyData} from '../fixtures/chat-history-data.mjs';
import {withChat,waitTurns} from '../fixtures/chat-workerd.mjs';
import {rehearsalModel} from '../fixtures/chat-rehearsal-model.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
const article='https://yindongliang.com/docs/example/';
const endpoint='https://fixture.search.ai.cloudflare.com/search';
const question='公开文章的目录怎么查找？', quote='选中的原文片段';
const clerk=`
  const user={id:window.subject,username:'test'};
  const session={user,id:'browser',status:'active',getToken:options=>window.token(options)};
  const clerk={user,session,addListener(fn){fn(clerk);return ()=>{};}};
  export const useClerk=()=>clerk;
  export const useAuth=()=>({isLoaded:true,isSignedIn:true,userId:user.id,sessionId:session.id});
  export const useUser=()=>({isLoaded:true,user});
  export const useSession=()=>({isLoaded:true,session});
  export const ClerkProvider=({children})=>children, UNSAFE_PortalProvider=ClerkProvider, ClerkLoaded=ClerkProvider;
  export const ClerkFailed=()=>null,ClerkLoading=ClerkFailed,SignInButton=ClerkFailed;
  export const UserButton=Object.assign(ClerkFailed,{MenuItems:ClerkFailed,Action:ClerkFailed});
  export const Show=({when,children,fallback})=>when==='signed-in'?children:fallback;
`;

async function client() {
  const backend=await bundle({absWorkingDir:root,entryPoints:['worker/unified.ts'],write:false,
    bundle:true,metafile:true,format:'esm',platform:'node',external:['cloudflare:*','workerd:*'],
    plugins:[{name:'virtual-route-maps',setup(builder){
      builder.onResolve({filter:/^\.\.\/dist\/route-(?:redirects|retirements)\.json$/},({path})=>({path,namespace:'virtual-map'}));
      builder.onLoad({filter:/.*/,namespace:'virtual-map'},()=>({contents:'{}',loader:'json'}));
    }}]});
  const inputs=Object.keys(backend.metafile.inputs);
  assert.ok(inputs.some(path=>path.includes('node_modules/agents/')));
  assert.ok(!inputs.some(path=>/(^|\/)(convex|@convex-dev)\//.test(path)));

  const {output}=await build({root,configFile:false,envDir:false,publicDir:false,logLevel:'error',
    plugins:[cloudflareClient(),tailwind(),{name:'test-identity',enforce:'pre',
      resolveId(id){if(id==='@clerk/react')return '\0test-identity';},
      load(id){if(id==='\0test-identity')return clerk;},
    }],
    define:{'import.meta.env.PUBLIC_CLERK_PUBLISHABLE_KEY':JSON.stringify('test-only'),
      'import.meta.env.SITE':JSON.stringify('https://yindongliang.com'),
      'import.meta.env.AI_SEARCH_PUBLIC_URL':JSON.stringify(endpoint)},
    build:{write:false,cssCodeSplit:false,rolldownOptions:{input:'tests/fixtures/chat-rehearsal-entry.mjs'}},
  });
  const assets=new Map();
  let entry,css;
  for (const item of output) {
    if(item.type==='chunk') {
      assertCloudflareScript(item.code,item.fileName);
      if(item.isEntry)entry=item.fileName;
      assets.set('/'+item.fileName,{contentType:'text/javascript',body:item.code});
    } else if(item.fileName.endsWith('.css')) {
      css=item.fileName;
      assets.set('/'+css,{contentType:'text/css',body:item.source});
    }
  }
  assert.ok(css && entry);
  const template=await readFile(root+'src/components/chat/BlogChatWidget.astro','utf8');
  const widget=template.split('---')[2].split('<script>')[0].replace('{pathname}','"/docs/example/"').replace('{title}','"公开文章示例"');
  assets.set('/',{contentType:'text/html',body:`<!doctype html><html lang="zh-CN"><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/${css}">
    <body class="blog-chat-layout"><button data-blog-search-trigger>搜索</button><div data-blog-search-root></div>
    <main><div class="book-page"><article class="markdown"><p>${quote}</p></article></div></main>
    ${widget}<script type="module" src="/${entry}"></script></body></html>`});
  return assets;
}

async function exercise(browser,assets,{worker,as,origin,sign,DB,issuer},width,history) {
  const mobile=width<640;
  const user=history?'memberE':'memberA';
  const call=as(user,'second-device');
  const ctx=await browser.newContext({viewport:{width,height:860},hasTouch:mobile,isMobile:mobile,
    serviceWorkers:'block',reducedMotion:'reduce'});
  const errors=[],sends=[];
  let offline=false;
  const disconnected=Promise.withResolvers();
  const started=performance.now();
  try {
    const page=await ctx.newPage();
    ctx.setDefaultTimeout(9000);
    page.on('pageerror',error=>errors.push(error.name));
    await ctx.routeWebSocket('**/*',socket=>{
      errors.push('unexpected socket');
      return socket.close();
    });
    await page.addInitScript(user=>{
      window.subject=user;
      // Keep copy assertions inside this disposable context, never modify the OS clipboard.
      Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{window.copied=text;}}});
    },user);
    await page.exposeFunction('token',options=>{
      assert.deepEqual(Object.keys(options),['skipCache']);
      return sign({sub:user,sid:'browser'});
    });
    await ctx.route('**/*',async route=>{
      const req=route.request(),url=new URL(req.url()),headers=await req.allHeaders();
      if(url.href===article && req.isNavigationRequest() && !headers.authorization)
        return route.fulfill({contentType:'text/html; charset=utf-8',body:'<p>引用目标</p>'});
      if(url.href===endpoint && !headers.authorization && !headers.cookie) {
        const cors={'access-control-allow-origin':origin,'access-control-allow-methods':'POST, OPTIONS',
          'access-control-allow-headers':'content-type'};
        return route.fulfill({headers:cors,json:{success:true,result:{chunks:[]}}});
      }
      if(url.origin!==origin) {errors.push('unapproved origin');return route.abort();}
      if(assets.has(url.pathname))return route.fulfill(assets.get(url.pathname));
      const path=url.pathname;
      if(path==='/favicon.png')return route.fulfill({status:204});
      if(path==='/search/recent.json')return route.fulfill({json:[]});
      if(path==='/search/references.json')return route.fulfill({json:{documents:[]}});
      if(path==='/api/v1/social/events'||path==='/api/v1/reader/events')return route.fulfill({contentType:'text/event-stream',body:''});
      if(path==='/api/v1/reader/listPageTextAnnotations')return route.fulfill({json:[]});
      if(path==='/api/v1/social/notifications.unreadCount')return route.fulfill({json:0});
      if(path==='/api/v1/me/membership')return route.fulfill({json:{configured:true,isPro:false}});
      if(path==='/api/v1/me/consultation-role')return route.fulfill({json:{ready:true,isAdmin:false}});
      const op=/^\/api\/v1\/assistant\/([a-zA-Z]+)$/.exec(path)?.[1];
      if(!op || req.method()!=='POST' || url.search || headers.origin!==origin || !headers.authorization) {
        errors.push('unexpected request '+path);return route.abort();
      }
      if(offline) {disconnected.resolve();return route.abort('internetdisconnected');}
      if(op==='sendMessage')sends.push(req.postDataJSON());
      const response=await worker.fetch(url.href,{method:'POST',headers:{origin,authorization:headers.authorization,
        'content-type':headers['content-type']},body:req.postData()});
      if(!response.ok)errors.push(op+' HTTP '+response.status);
      const body=await response.text();
      assert.doesNotMatch(body,/PRIVATE_HISTORY_TOOL_RESULT|private-prompt|contextAnswer|originalStreamId/);
      return route.fulfill({status:response.status,contentType:'application/json',body});
    });

    const button=name=>page.getByRole('button',{name,exact:true});
    const input=page.getByRole('textbox',{name:'向 AI 博客助手提问'});
    const last=()=>page.locator('.agent-chat__turn').last();
    const panel=page.locator('#blog-chat-panel');
    const close=async()=>{await button('关闭博客助手').click();await panel.waitFor({state:'hidden'});};
    const search=async text=>{
      await page.locator('[data-blog-search-trigger]').click();
      await page.locator('[data-blog-search-input]').fill(text);
      await page.locator('[data-search-ask-ai]').click();
      await input.waitFor();
      assert.equal(await panel.evaluate(node=>node.matches(':modal')),mobile);
    };
    const send=async text=>{
      await input.fill(text);
      await button('发送问题').click();
      await last().locator('.blog-chat__user').getByText(text,{exact:true}).waitFor();
    };
    const streaming=async()=>last().locator('[data-message-state="streaming"] .blog-chat__answer')
      .filter({hasText:'已查阅公开文章'}).waitFor();
    const finished=async()=>last().locator('.blog-chat__finished').waitFor();
    await page.goto(origin);
    await search('保留未发送的草稿');
    await page.waitForFunction(()=>document.querySelector('textarea')?.value==='保留未发送的草稿');
    await close();
    await search(question);
    await button('保留草稿').click();
    assert.equal(await input.inputValue(),'保留未发送的草稿');
    await close();
    await search(question);
    await button('使用搜索问题').click();
    assert.equal(await input.inputValue(),question);
    await close();
    await page.locator('article p').evaluate(element=>{
      const range=document.createRange();
      range.selectNodeContents(element);
      const selection=getSelection(); selection.removeAllRanges();selection.addRange(range);
    });
    await page.locator('[data-selection-action="ask-ai"]').click();
    await page.locator('[data-quote-attachment]').waitFor();
    assert.equal(await input.inputValue(),question);
    assert.equal(sends.length,0);
    if(history){
      await page.getByText('历史问题第26轮',{exact:true}).waitFor();
      await button('查看更早的消息').click();
      await page.locator('.blog-chat__user').getByText('历史问题第1轮',{exact:true}).waitFor();
      assert.equal(await page.locator('.agent-chat__turn').count(),26);
    }
    const first=performance.now();
    await button('发送问题').click();
    await streaming();
    const firstTextMs=Math.round(performance.now()-first);
    await finished();
    const {conversationId}=sends[0];
    assert.equal(sends[0].quote,quote);
    assert.equal(sends[0].prompt,question);
    assert.equal((await waitTurns(call,conversationId,'completed')).order,history?27:1);
    if(history)assert.equal(conversationId,'history-E');
    const inference=await (await worker.fetch('/test-model')).json();
    assert.equal(inference[0].filter(m=>m.role==='assistant').length,history?4:0);
    await last().getByRole('button',{name:'复制回答和出处'}).click();
    await last().getByRole('button',{name:'回答和出处已复制'}).waitFor();
    assert.equal(await page.evaluate(()=>window.copied),'已查阅公开文章，请参看 [1]\n\n[1] 公开文章示例 '+article);
    const [tab]=await Promise.all([ctx.waitForEvent('page'),last().locator('.blog-chat__answer a').click()]);
    await tab.getByText('引用目标').waitFor();
    assert.equal(tab.url(),article);
    await tab.close();
    await page.bringToFront();

    await send('手动停止');
    await last().getByText('保留这段部分回答',{exact:true}).waitFor();
    await button('停止生成').click();
    await last().getByText('已停止生成。当前回答可能不完整。',{exact:true}).waitFor();
    await send('重试演练');
    await last().getByRole('alert').waitFor();
    await last().getByRole('button',{name:'重新生成'}).click();
    await streaming();
    offline=true;
    await waitTurns(call,conversationId,'completed');
    await Promise.race([disconnected.promise,new Promise((_,reject)=>
      setTimeout(()=>reject(Error('missing head poll while offline')),3500).unref())]);
    assert.equal(await last().locator('.blog-chat__finished').count(),0);
    const reconnect=performance.now();
    offline=false;
    await page.evaluate(()=>window.dispatchEvent(new Event('online')));
    await finished();
    const reconnectMs=Math.round(performance.now()-reconnect);
    assert.equal(sends.length,4);
    assert.notEqual(sends[2].requestId,sends[3].requestId);
    assert.equal(sends[2].prompt,sends[3].prompt);
    assert.ok(sends.every(item=>item.conversationId===conversationId));
    const rows=(await call('listThreadMessages',{conversationId,limit:20})).page;
    assert.deepEqual(rows.slice(0,4).map(row=>row.status),['completed','failed','canceled','completed']);
    assert.equal(rows[0].order,history?30:4);
    assert.equal(await DB.prepare("SELECT count(*) n FROM rate_limit_charges WHERE name='assistantQuestions'").first('n'),4);
    // Reload from storage after losing all in-page state. The separate
    // chat-workerd recovery probe also evicts an object during a running turn.
    await page.reload();
    await input.waitFor();
    await finished();
    await button('历史对话').click();
    await page.getByRole('option').first().click();
    await button('对话操作').click();
    await page.getByRole('menuitem',{name:'删除对话'}).click();
    await page.getByRole('alertdialog').getByRole('button',{name:'删除对话'}).click();
    await button('如何用 Git 管理代码提交？').waitFor();
    assert.deepEqual((await call('listConversations',{limit:20})).page,[]);
    await call('getConversation',{conversationId},404);
    if(history)assert.equal((await as('memberF')('listConversations',{limit:20})).page.length,1);
    assert.deepEqual(errors,[]);
    return {width,history,questions:sends.length,confirmed:rows[0].order,firstTextMs,reconnectMs,
      disconnected:true,recovered:true,deleted:true,elapsedMs:Math.round(performance.now()-started)};
  } catch(error) {
    console.error({width,history,errors:errors.slice(0,4),sends:sends.length});
    throw error;
  } finally {
    await ctx.unrouteAll({behavior:'wait'});
    await ctx.close();
  }
}

const assets=await client();
const browser=await chromium.launch({headless:true});
const runs=[];
try {
  for(const width of [1366,390]) for(const history of [false,true]){
    await withChat(async env=>{
      const {worker,DB,issuer}=env;
      const {CHAT,CHAT_REFERENCES}=await worker.getEnv();
      const id='a'.repeat(64);
      await CHAT_REFERENCES.put('references.json',JSON.stringify({version:1,documents:[{
        id,key:'tcitry-blog/articles/'+id+'.md',hash:'b'.repeat(64),url:article,
        title:'公开文章示例',sourceKind:'author',
      }]}));
      if(history) {
        const {archive}=chatArchive(historyData(issuer).snapshot);
        const bindings={CHAT,list:()=>worker.listDurableObjectIds('CHAT')};
        for(const mode of ['rebuild','verify'])assert.deepEqual(
          await importChat(DB,bindings,archive,archive.checksum,mode),{objects:2,verifiedTurns:28});
      } else {
        await DB.prepare("INSERT INTO identity_map VALUES(?,?,?,'import',0)").bind(issuer,'memberA',issuer+'|memberA').run();
      }
      runs.push(await exercise(browser,assets,env,width,history));
    },'history',rehearsalModel,{unified:true});
  }
} finally {await browser.close();}
console.log(JSON.stringify({unified:true,runs,attempts:4,resumed:runs.filter(r=>r.recovered).length,
  migratedFollowUps:runs.filter(r=>r.history && r.confirmed===30).length}));
