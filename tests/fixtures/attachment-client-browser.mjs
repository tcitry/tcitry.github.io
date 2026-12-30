// Standalone, local-only Chromium smoke check for the actual attachment UI.
// No Clerk credentials, production routes or live cloud services are used.
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {chromium} from 'playwright';
import {attachmentAlias} from './attachment-client-build.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const bytes = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
const fixture = await build({
  stdin: {resolveDir: root, loader: 'tsx', contents: `
    import {createRoot} from 'react-dom/client';
    import {useState} from 'react';
    import {createWorkerSession} from './src/components/auth/worker-session';
    import {WorkerAttachmentProvider} from './src/components/comments/worker-attachment-hooks';
    import CommentImages from './src/components/comments/CommentImages';
    import {ConsultationImagePicker, useConsultationImages} from './src/components/consultations/ConsultationImages';

    function Composer() {
      const draft = useConsultationImages();
      const [ids, setIds] = useState([]);
      return <>
        <ConsultationImagePicker draft={draft} disabled={false} />
        <button id="upload" onClick={async () => setIds(await draft.upload())}>上传</button>
        <output>{ids.join(',')}</output>
        <CommentImages images={[{id:'first',contentType:'image/gif',size:${bytes.length},url:'https://untrusted.invalid/'}]} />
        <CommentImages purpose="consultation" label="咨询图片"
          images={[{id:'second',contentType:'image/gif',size:${bytes.length}}]} />
      </>;
    }
    const root = createRoot(document.getElementById('app'));
    let current;
    window.login = id => {
      const session = createWorkerSession({
        current: () => ({userId:id, sessionId:'session-' + id}),
        getToken: async () => 'test-' + id,
      });
      current = session;
      root.render(<WorkerAttachmentProvider session={session}><Composer /></WorkerAttachmentProvider>);
    };
    window.logout = () => current.close();
    window.login('a');
  `},
  plugins: [attachmentAlias], format: 'esm', bundle: true, write: false, outfile: 'test.js', logLevel: 'silent',
  jsx: 'automatic', platform: 'browser', define: {'process.env.NODE_ENV': '"production"'},
});
const origin = 'https://fixture.invalid';
const requests = [];
const blocked = [];
const browser = await chromium.launch({headless: true});
try {
  const page = await browser.newPage({serviceWorkers: 'block'});
  page.setDefaultTimeout(10000);
  await page.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) {
      blocked.push(url.protocol);
      return route.abort();
    }
    if (url.pathname === '/') return route.fulfill({
      contentType: 'text/html', body: '<!doctype html><meta charset=utf-8><div id=app></div><script type=module src=/app.js></script>',
    });
    if (url.pathname === '/app.js') return route.fulfill({
      contentType: 'text/javascript', body: fixture.outputFiles.find(file => file.path.endsWith('.js')).text,
    });
    if (!url.pathname.startsWith('/api/v1/attachments/')) return route.abort();
    const method = req.method();
    const {authorization} = await req.allHeaders();
    requests.push({method, path: url.pathname, authorization});
    if (method === 'GET') return route.fulfill({contentType: 'image/gif', body: bytes});
    if (method === 'DELETE') return route.fulfill({json: {discarded: true}});
    return route.fulfill({json: {imageId: 'upload-' + requests.filter(r => r.method === 'POST').length}});
  });
  await page.goto(origin);
  const images = page.locator('.blog-comments__image-trigger img');
  const sources = () => images.evaluateAll(nodes => nodes.map(node => node.src));
  await page.waitForFunction(() => document.querySelectorAll('.blog-comments__image-trigger img').length === 2 &&
    Array.from(document.querySelectorAll('.blog-comments__image-trigger img')).every(img => img.naturalWidth === 1));
  const first = await sources();
  assert.ok(first.every(url => url.startsWith('blob:')));
  assert.deepEqual(requests.map(r => r.path).sort(), ['/api/v1/attachments/comment/first', '/api/v1/attachments/consultation/second']);
  assert.ok(requests.every(r => r.authorization === 'Bearer test-a'));
  await images.nth(1).click();
  const full = page.getByRole('dialog', {name:'咨询图片'}).locator('img');
  assert.equal(await full.getAttribute('src'), first[1]);
  await page.keyboard.press('Escape');
  await full.waitFor({state:'detached'});
  const choose = page.locator('input[type=file]');
  const input = {name:'test.gif',mimeType:'image/gif',buffer:bytes};
  await choose.setInputFiles(Array(5).fill(input));
  await page.getByText('每条消息最多添加 4 张图片。').waitFor();
  assert.equal(requests.length, 2);
  await choose.setInputFiles(Array(4).fill(input));
  await page.locator('#upload').click();
  await page.getByText('upload-1,upload-2,upload-3,upload-4').waitFor();
  await page.locator('#upload').click();
  const discarded = page.waitForResponse(response => response.request().method() === 'DELETE');
  await page.getByRole('button', {name:'移除图片 1'}).click();
  await page.locator('li[data-status=ready]').nth(3).waitFor({state: 'detached'});
  await discarded;
  assert.equal(requests.filter(r => r.method === 'POST').length, 4);
  assert.ok(requests.filter(r => r.method === 'POST').every(r => r.path === '/api/v1/attachments/consultation'));
  await page.evaluate(() => window.login('b'));
  await page.waitForFunction(old => {
    const nodes = Array.from(document.querySelectorAll('.blog-comments__image-trigger img'));
    return nodes.length === 2 && nodes.every(img => !old.includes(img.src) && img.naturalWidth === 1);
  }, first);
  assert.equal(await page.locator('li[data-status]').count(), 0);
  assert.equal(await page.locator('output').textContent(), '');
  const second = await sources();
  await page.evaluate(() => window.logout());
  await page.locator('#upload').waitFor({state:'detached'});
  assert.equal(await images.count(), 0);
  assert.ok(requests.filter(r => r.method === 'DELETE').every(r => r.authorization === 'Bearer test-a'));
  assert.ok(requests.some(r => r.method === 'DELETE' && r.path === '/api/v1/attachments/consultation/upload-1'));
  assert.equal(requests.filter(r => r.authorization === 'Bearer test-b' && r.method === 'GET').length, 2);
  assert.deepEqual(blocked, []);
  assert.equal(await page.evaluate(async urls => {
    for (const url of urls) if (await fetch(url).then(() => true, () => false)) return false;
    return true;
  }, [...first, ...second]), true);
  console.log('Attachment preview, ID-only URLs, four images, discard, logout and switch passed.');
} finally {
  await browser.close();
}
