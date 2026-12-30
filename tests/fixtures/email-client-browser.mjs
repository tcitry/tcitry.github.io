// Worker-mode browser checks. No requests leave this synthetic origin.
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {chromium} from 'playwright';
import {socialAlias} from './social-client-build.mjs';

const root = fileURLToPath(new URL('../../',import.meta.url));
const bundle = await build({
  stdin:{loader:'tsx', resolveDir:root, contents:`
    import {createRoot} from 'react-dom/client';
    import {createWorkerSession} from './src/components/auth/worker-session';
    import {WorkerSocialProvider} from './src/components/social/worker-social-session';
    import EmailSettingsPanel from './src/components/reader/EmailSettingsPanel';
    import EmailUnsubscribe from './src/components/email/EmailUnsubscribe';
    const app = createRoot(document.getElementById('app'));
    let session;
    window.switchAccount = userId => {
      session?.close();
      const sessionId = crypto.randomUUID();
      session = userId && createWorkerSession({
        current: () => ({userId,sessionId}), getToken: async () => 'fixture-' + userId,
      });
      app.render(<WorkerSocialProvider session={session}><EmailSettingsPanel /></WorkerSocialProvider>);
    };
    if (location.pathname === '/email/unsubscribe/') app.render(<EmailUnsubscribe />);
    else window.switchAccount('reader');
  `},
  absWorkingDir:root, plugins:[socialAlias], alias:{'@clerk/react':'./tests/fixtures/services-clerk.tsx'},
  bundle:true, write:false, metafile:true, outfile:'app.js', jsx:'automatic', format:'esm', platform:'browser', logLevel:'error',
  define:{'process.env.NODE_ENV':'"production"', 'import.meta.env.DEV':'false'},
});
assert.ok(!Object.keys(bundle.metafile.inputs).some(path => /(^|\/)convex\//.test(path)));
const browser = await chromium.launch({headless:true});
try {
  const page = await browser.newPage({serviceWorkers:'block'});
  page.setDefaultTimeout(6000);
  const origin = 'https://fixture.invalid';
  const errors = [], calls = [];
  const initial = {enabled:true,commentReply:true,likes:true,newComment:false,newsletter:false,
    cachedEmail:null,emailDisabled:false,isAdmin:false,commentReplyDeliveryEnabled:false};
  let release;
  page.on('pageerror', () => errors.push('client error'));
  await page.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) {errors.push('external request'); return route.abort();}
    const headers = await req.allHeaders();
    if (headers.referer?.includes('token=')) errors.push('referrer');
    if (['/email/unsubscribe/','/account'].includes(url.pathname)) return route.fulfill({contentType:'text/html',
      body:'<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer"><div id=app></div><script type=module src=/app.js></script>'});
    if (url.pathname==='/app.js') return route.fulfill({contentType:'text/javascript',
      body:bundle.outputFiles.find(f=>f.path.endsWith('.js')).text});
    if (url.search || req.method()!=='POST' || headers.origin!==origin || !url.pathname.startsWith('/api/v1/email/')) {
      errors.push('invalid request'); return route.abort();
    }
    const action = url.pathname.split('/').pop();
    const body = req.postDataJSON();
    const auth = headers.authorization;
    calls.push({action,body,auth});
    const ok = json => route.fulfill({json});
    if (action==='getByToken') return ok(initial);
    if (action==='unsubscribeByToken') return ok({...initial,commentReply:false});
    if (action==='updateByToken') return ok({...initial,commentReply:false,likes:false});
    if (action==='getMine') return ok({...initial,isAdmin:auth==='Bearer fixture-author'});
    if (action==='updateMine') {
      if (auth==='Bearer fixture-author') await new Promise(resolve => {release=resolve;});
      return ok({...initial,...body,isAdmin:auth==='Bearer fixture-author'});
    }
    errors.push('unexpected operation');
    return route.abort();
  });
  const button = name => page.getByRole('button',{name,exact:true});
  const token = 'fixture-only';
  await page.goto(origin+'/email/unsubscribe/?token='+token+'&category=commentReply');
  await button('确认退订「评论回复」').waitFor();
  assert.deepEqual(calls.map(c=>c.action),['getByToken']);
  assert.equal(new URL(page.url()).search,'');
  await button('确认退订「评论回复」').click();
  await page.getByText('已退订「评论回复」邮件。').waitFor();
  await page.locator('[data-slot="switch"]').filter({hasText:'点赞'}).click();
  await page.getByText('已更新邮件通知偏好。').waitFor();
  assert.deepEqual(calls,[
    {action:'getByToken',body:{token},auth:undefined},
    {action:'unsubscribeByToken',body:{token,category:'commentReply'},auth:undefined},
    {action:'updateByToken',body:{token,likes:false},auth:undefined},
  ]);
  await page.goto(origin+'/account');
  await button('全部关闭').click();
  await page.getByText('已保存邮件通知设置。').waitFor();
  assert.deepEqual(calls.at(-1),{action:'updateMine',auth:'Bearer fixture-reader',
    body:{enabled:false,commentReply:false,likes:false,newComment:false,newsletter:false}});
  const admin = page.locator('[data-slot="switch"]').filter({hasText:'新评论'});
  await page.evaluate(()=>window.switchAccount('author'));
  await admin.waitFor();
  const sent = page.waitForRequest(req=>req.url().endsWith('/updateMine'));
  await button('全部关闭').click();
  await sent;
  await page.evaluate(()=>window.switchAccount('other'));
  await button('全部关闭').waitFor();
  assert.equal(calls.at(-1).auth,'Bearer fixture-other');
  release();
  await admin.waitFor({state:'detached'});
  assert.equal(await page.getByText('已保存邮件通知设置。').count(),0);
  await page.evaluate(()=>window.switchAccount(null));
  await button('全部关闭').waitFor({state:'detached'});
  assert.deepEqual(errors,[]);
  console.log('Worker email UI passed explicit guest confirmation, private updates, stale account writes and logout.');
} finally {
  await browser.close();
}
