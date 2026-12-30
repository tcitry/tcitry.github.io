// Runs the actual workspace and chat tree against either disposable workerd
// bindings or the deterministic responder below. No credentials or network.
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {chromium} from 'playwright';
import {socialAlias} from './social-client-build.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
const origin='https://fixture.invalid';
const source={id:'1',title:'公开文章',url:'https://yindongliang.com/docs/example/',sourceKind:'author'};
const entry=`
  import {createRoot} from 'react-dom/client';
  import {useState} from 'react';
  import {createWorkerSession} from './src/components/auth/worker-session';
  import {WorkerSocialProvider} from './src/components/social/worker-social-session';
  import AssistantWorkspace from './src/components/chat/AssistantWorkspace';
  const root=createRoot(document.getElementById('app'));
  const noop=()=>{};
  let session;
  function Workspace() {
    const [request,setRequest]=useState();
    window.handoff=(text,kind)=>setRequest({text,kind,id:crypto.randomUUID()});
    return <AssistantWorkspace initialView="chat" onReady={noop} onClose={noop}
      requestedPrompt={request} onPromptConsumed={()=>setRequest(undefined)} />;
  }
  window.switchUser=userId=>{
    session?.close();
    const sessionId=crypto.randomUUID();
    window.__readerAuth.switchSession(userId,userId&&sessionId);
    session=userId && createWorkerSession({
      current:()=>({userId,sessionId}),getToken:async()=> 'fixture-'+userId,
    },async(url,init)=>{
      if(url==='/api/v1/social/events') return new Response(new ReadableStream({
        start(controller){init.signal.addEventListener('abort',()=>controller.close(),{once:true});}
      }),{headers:{'content-type':'text/event-stream'}});
      if(url==='/api/v1/me/consultation-role') return Response.json({ready:true,isAdmin:false});
      if(url==='/api/v1/me/membership') return Response.json({configured:true,isPro:false});
      if(url==='/api/v1/social/notifications.unreadCount') return Response.json(0);
      return fetch(url,init);
    });
    root.render(<WorkerSocialProvider session={session}><Workspace/></WorkerSocialProvider>);
  };
  window.switchUser('reader');
`;

export async function buildChatClient() {
  const bundle=await build({
    stdin:{contents:entry,loader:'tsx',resolveDir:root},absWorkingDir:root,
    bundle:true,write:false,outfile:'app.js',format:'esm',platform:'browser',jsx:'automatic',
    plugins:[socialAlias],alias:{'@clerk/react':'./tests/fixtures/services-clerk.tsx'},
    metafile:true,logLevel:'error',define:{'process.env.NODE_ENV':'"production"',
      'import.meta.env.PUBLIC_CLERK_PUBLISHABLE_KEY':'"public-fixture"','import.meta.env.DEV':'false'},
  });
  const inputs=Object.keys(bundle.metafile.inputs);
  assert.ok(inputs.includes('src/components/chat/AgentChat.tsx'));
  assert.ok(inputs.includes('src/components/chat/AssistantWorkspace.tsx'));
  assert.ok(inputs.includes('src/components/chat/worker-chat-hooks.ts'));
  assert.deepEqual(inputs.filter(path=>/(^|\/)(convex|@convex-dev)\//.test(path)),[]);
  return bundle.outputFiles.find(f=>f.path.endsWith('.js')).text;
}

async function workspace(call,exercise) {
  const body=await buildChatClient();
  const browser=await chromium.launch({headless:true});
  try {
    const page=await browser.newPage({serviceWorkers:'block',viewport:{width:520,height:860},reducedMotion:'reduce'});
    page.setDefaultTimeout(15000);
    const errors=[],requests=[];
    page.on('pageerror',()=>errors.push('page error'));
    page.on('websocket',()=>errors.push('unexpected WebSocket'));
    await page.route('**/*',async route=>{
      const request=route.request();
      const url=new URL(request.url());
      if (url.origin!==origin || url.search) {errors.push('unapproved origin');return route.abort();}
      if (url.pathname==='/') return route.fulfill({contentType:'text/html',
        body:'<!doctype html><meta charset=utf-8><main id=app></main><script type=module src=/app.js></script>'});
      if (url.pathname==='/app.js') return route.fulfill({contentType:'text/javascript',body});
      if (url.pathname==='/favicon.png') return route.fulfill({status:204});
      const headers=await request.allHeaders();
      const action=/^\/api\/v1\/assistant\/([a-zA-Z]+)$/.exec(url.pathname)?.[1];
      if (!action || request.method()!=='POST' || headers.origin!==origin ||
          !headers.authorization?.startsWith('Bearer fixture-')) {
        errors.push('invalid request');return route.abort();
      }
      const args=request.postDataJSON();
      if (action==='sendMessage') requests.push(args);
      try {
        const data=await call(action,args,headers.authorization);
        return route.fulfill({json:data});
      } catch (err) {
        if (err.message==='OFFLINE') return route.abort();
        if (err.message==='NOT_FOUND') return route.fulfill({status:404,json:{code:'NOT_FOUND'}});
        errors.push('handler rejected '+action);
        return route.fulfill({status:503,json:{code:'UNAVAILABLE'}});
      }
    });
    const button=name=>page.getByRole('button',{name,exact:true});
    const input=page.getByRole('textbox',{name:'向 AI 博客助手提问'});
    const turns=page.locator('.agent-chat__turn');
    const prompt=question=>page.locator('.blog-chat__user').filter({has:page.getByText(question,{exact:true})});
    async function send(question) {
      await input.fill(question);
      await input.press('Enter');
      await prompt(question).last().waitFor();
    }
    async function answered(question) {
      const turn=turns.filter({has:prompt(question)}).last();
      await turn.locator('.blog-chat__finished').waitFor();
      assert.ok((await turn.locator('.blog-chat__answer').innerText()).trim());
    }
    const open=async title=>{
      await button('历史对话').click();
      const option=page.getByRole('option',{name:title,exact:true});
      for (let index=0; index<50; index++) {
        const more=button('更多对话');
        await option.or(more).first().waitFor();
        if (await option.count()) break;
        await more.click();
      }
      await option.click();
      await page.locator('.agent-chat__title').filter({hasText:title}).waitFor();
    };
    await page.goto(origin);
    await input.waitFor();
    await exercise({page,button,input,turns,prompt,send,answered,open,requests});
    assert.deepEqual(errors,[]);
    return {requests,conversationId:requests.at(-1)?.conversationId};
  } finally {await browser.close();}
}

// Callback receives only synthetic API parameters and returns the unwrapped
// data. The workerd harness signs and sends its own local requests.
export async function checkChatBrowser(call,options={}) {
  const {historyTitle,historyPrompt,historyQuote,historySource,olderPrompt,
    prompt:first='检索公开文章',followUp='继续说明'}=options;
  return workspace(call,async ({page,button,prompt,send,answered,open,requests})=>{
    if (historyTitle) {
      await open(historyTitle);
      if (olderPrompt) {
        for (let index=0; index<50 && !await prompt(olderPrompt).count(); index++) {
          const before=await page.locator('.agent-chat__turn').count();
          await button('查看更早的消息').click();
          await page.waitForFunction(n=>document.querySelectorAll('.agent-chat__turn').length>n,before);
        }
        await prompt(olderPrompt).first().waitFor();
      }
      if (historyPrompt) await prompt(historyPrompt).first().waitFor();
      if (historyQuote) await page.locator('[data-sent-quote]').filter({hasText:historyQuote}).first().waitFor();
      if (historySource) {
        const link=page.locator('.agent-chat__turn a').filter({visible:true});
        if (!(await link.evaluateAll(items=>items.map(a=>a.href))).includes(historySource)) {
          await page.getByText(/篇来源/).first().click();
        }
        await page.waitForFunction(url=>Array.from(document.links).some(a=>a.href===url),historySource);
      }
    } else {
      await button('新对话').click();
      await page.locator('.agent-chat__title').filter({hasText:'新对话'}).waitFor();
      await send(first);
      await answered(first);
      await page.reload();
      await answered(first);
      assert.equal(await prompt(first).count(),1);
    }
    assert.equal(requests.length,historyTitle ? 0 : 1);
    await send(followUp);
    await answered(followUp);
    assert.equal(requests.length,historyTitle ? 1 : 2);
    assert.equal(requests[0].conversationId,requests.at(-1).conversationId);
  });
}

function synthetic() {
  let rows=[],title='新对话',exists=false;
  const create=(prompt,quote=null)=>({id:'t'+(rows.length+1),order:rows.length+1,prompt,quote,
    answer:'文章依据 [1]',sources:[source],status:'completed',phase:null,error:null,
    toolCalls:1,createdAt:100,completedAt:200});
  const seed=()=>{
    title='历史会话'; exists=true;
    for(let i=1;i<=25;i++) rows.unshift(create('旧问题'+i,'旧引文'+i));
  };
  const call=async(action,input,auth)=>{
    if (auth.endsWith('other') && action==='listConversations') return {page:[],isDone:true,continueCursor:''};
    if (action==='createConversation') {
      assert.match(input.requestId,/^[a-z0-9-]{36}$/);
      exists=true;
      return 'conversation';
    }
    const page=(items,next='')=>({page:items,isDone:!next,continueCursor:next});
    if (action==='listConversations') {
      if(title==='历史会话' && !input.cursor) return page([{id:'newer',title:'近期会话',updatedAt:20}],'older');
      return page(exists ? [{id:'conversation',title,updatedAt:10}] : []);
    }
    if(input.conversationId==='newer' && action==='getConversation')
      return {id:'newer',title:'近期会话',threadId:'newer-thread',activeRun:null};
    if(input.conversationId==='newer' && action==='listThreadMessages') return page([]);
    assert.equal(input.conversationId,'conversation');
    if (action==='getConversation') return {id:input.conversationId,title,threadId:'old-thread',activeRun:null};
    if (action==='listThreadMessages') {
      const offset=Number(input.cursor??0);
      const next=offset+input.limit;
      return page(rows.slice(offset,next),rows.length>next?String(next):'');
    }
    if (action==='sendMessage') {
      title=input.prompt;
      const item=create(input.prompt,input.quote);
      if (input.prompt==='等待停止') Object.assign(item,{answer:'流式正文',status:'running',phase:'writing',completedAt:null});
      if (input.prompt==='重新回答' && rows[0]?.prompt!==input.prompt)
        Object.assign(item,{answer:'',status:'failed',error:'PRIVATE_PROVIDER_ERROR'});
      rows.unshift(item);
      return item.id;
    }
    if (action==='cancel') {
      Object.assign(rows[0],{status:'canceled',phase:null,completedAt:200});
      return null;
    }
    if (action==='deleteConversation') {
      exists=false; rows=[]; title='新对话';
      return null;
    }
    throw Error('Unexpected operation');
  };
  return {call,seed};
}

if (process.argv[1]===fileURLToPath(import.meta.url)) {
  const archive=synthetic();
  archive.seed();
  await checkChatBrowser(archive.call,{historyTitle:'历史会话',historyPrompt:'旧问题25',
    historyQuote:'旧引文25',historySource:source.url,olderPrompt:'旧问题3'});
  await workspace(synthetic().call,async({page,button,input,turns,prompt,send,answered,requests})=>{
    const handoff=(text,kind)=>page.evaluate(([text,kind])=>window.handoff(text,kind),[text,kind]);
    await button('如何用 Git 管理代码提交？').click();
    assert.equal(await input.evaluate(element=>document.activeElement===element),true);
    await handoff('搜索带入','prompt');
    await button('使用搜索问题').click();
    await handoff('选中原文','quote');
    await page.locator('[data-quote-attachment]').waitFor();
    assert.equal(await input.inputValue(),'搜索带入');
    await input.press('Enter');
    await answered('搜索带入');
    assert.equal(requests[0].quote,'选中原文');
    assert.equal(await page.locator('[data-sent-quote]').innerText(),'选中原文');
    assert.equal(await page.locator('.blog-chat__answer a').first().getAttribute('href'),source.url);
    await send('等待停止');
    await button('停止生成').waitFor();
    await page.getByText('流式正文',{exact:true}).waitFor();
    await page.reload();
    await button('停止生成').click();
    await page.getByText('已停止生成。当前回答可能不完整。',{exact:true}).waitFor();
    assert.equal(await prompt('等待停止').count(),1);
    await handoff('重试引文','quote');
    await page.locator('[data-quote-attachment]').waitFor();
    await send('重新回答');
    const failed=turns.filter({has:page.getByRole('alert')});
    await failed.getByText('1 篇来源').waitFor();
    assert.equal(await failed.locator('.blog-chat__answer').count(),0);
    await button('重新生成').click();
    await answered('重新回答');
    assert.notEqual(requests.at(-1).requestId,requests.at(-2).requestId);
    assert.equal(requests.at(-1).quote,'重试引文');
    assert.ok(!(await page.locator('main').innerText()).includes('PRIVATE_PROVIDER_ERROR'));
    await page.evaluate(()=>window.switchUser('other'));
    await button('如何用 Git 管理代码提交？').waitFor();
    assert.equal(await turns.count(),0);
    await page.evaluate(()=>window.switchUser('reader'));
    await answered('重新回答');
    await button('对话操作').click();
    await page.getByRole('menuitem',{name:'删除对话'}).click();
    const dialog=page.getByRole('alertdialog');
    await dialog.getByRole('button',{name:'取消'}).last().click();
    assert.equal(await turns.count(),4);
    await button('对话操作').click();
    await page.getByRole('menuitem',{name:'删除对话'}).click();
    await dialog.getByRole('button',{name:'删除对话'}).click();
    await button('如何用 Git 管理代码提交？').waitFor();
    await page.reload();
    await button('如何用 Git 管理代码提交？').waitFor();
    assert.equal(await turns.count(),0);
  });
  console.log('Worker chat passed isolated workspace handoff, pagination, citations, streaming, cancellation, retry, account switch and deletion.');
}
