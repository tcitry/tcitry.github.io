import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createServer} from 'vite';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';
import {chromium} from 'playwright';

const root = fileURLToPath(new URL('../..', import.meta.url));
const fixture = (name) => fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url));
const artifacts = process.env.BLOG_SCREENSHOT_DIR ?? join(tmpdir(), 'blog-email-settings');
const cacheDir = await mkdtemp(join(tmpdir(), 'email-settings-vite-'));
await mkdir(artifacts, {recursive: true});
const server = await createServer({
  root, configFile: false, envDir: false, publicDir: false, cacheDir,
  plugins: [react(), tailwind()],
  optimizeDeps: {entries: ['tests/fixtures/services-ui.html']},
  resolve: {alias: [
    {find: /^convex\/react$/, replacement: fixture('services-convex.tsx')},
    {find: /^convex\/react-clerk$/, replacement: fixture('services-convex.tsx')},
    {find: /^@clerk\/react$/, replacement: fixture('services-clerk.tsx')},
    {find: /^@convex-dev\/agent\/react$/, replacement: fixture('services-agent.tsx')},
  ]},
  define: {
    'import.meta.env.PUBLIC_CLERK_PUBLISHABLE_KEY': JSON.stringify('fixture-public-key'),
    'import.meta.env.PUBLIC_CONVEX_URL': JSON.stringify('https://fixture.convex.cloud'),
  },
  server: {host: '127.0.0.1', port: 0},
  logLevel: 'warn',
});

const myTab = (page, name) => page.getByRole('radiogroup', {name: '我的内容分类', exact: true}).getByRole('radio', {name, exact: true});
const switchMetrics = async (page, name) => page.evaluate((label) => {
  const root = [...document.querySelectorAll('[data-slot="switch"]')].find(node => node.textContent?.includes(label));
  if (!root) return null;
  const content = root.querySelector('[data-slot="switch-content"]');
  const control = root.querySelector('[data-slot="switch-control"]');
  const thumb = root.querySelector('[data-slot="switch-thumb"]');
  const description = root.querySelector('[data-slot="description"]');
  const labelEl = root.querySelector('[data-slot="label"]');
  const rootBox = root.getBoundingClientRect();
  const controlBox = control?.getBoundingClientRect();
  const labelBox = labelEl?.getBoundingClientRect();
  const descriptionBox = description?.getBoundingClientRect();
  const contentBox = content?.getBoundingClientRect();
  const style = control ? getComputedStyle(control) : null;
  const thumbStyle = thumb ? getComputedStyle(thumb) : null;
  return {
    controlWidth: controlBox?.width ?? 0,
    controlHeight: controlBox?.height ?? 0,
    controlBackground: style?.backgroundColor ?? '',
    thumbWidth: thumb?.getBoundingClientRect().width ?? 0,
    checked: root.getAttribute('data-selected') === 'true' || root.getAttribute('aria-checked') === 'true',
    controlRightAligned: controlBox ? Math.abs(rootBox.right - controlBox.right) < 6 : false,
    descriptionUnderLabel: descriptionBox && labelBox ? descriptionBox.top >= labelBox.bottom - 2 : false,
    descriptionAlignedWithLabel: descriptionBox && labelBox ? Math.abs(descriptionBox.left - labelBox.left) < 4 : false,
    verticallyCentered: controlBox && contentBox
      ? Math.abs((controlBox.top + controlBox.height / 2) - (contentBox.top + contentBox.height / 2)) < 10
      : false,
  };
}, name);

try {
  await server.listen();
  const base = new URL(server.resolvedUrls.local[0]);
  const browser = await chromium.launch({headless: true});
  const context = await browser.newContext({viewport: {width: 440, height: 860}, serviceWorkers: 'block'});
  await context.route('**/*', (route) => new URL(route.request().url()).origin === base.origin ? route.continue() : route.abort());
  const page = await context.newPage();
  await page.goto(new URL('/tests/fixtures/services-ui.html', base).href);
  await page.locator('.assistant-workspace__switcher').getByRole('radio', {name: '我的', exact: true}).waitFor();
  await myTab(page, '邮件通知').click();
  await page.getByText('邮件发送已暂停。你仍可修改订阅偏好或退订。').waitFor();
  await page.locator('[data-slot="switch"]').filter({hasText: '启用邮件通知'}).waitFor();

  const masterOff = await switchMetrics(page, '启用邮件通知');
  assert.ok(masterOff && masterOff.controlWidth >= 28 && masterOff.controlHeight >= 12, 'master switch renders a visible track');
  assert.ok(masterOff.thumbWidth >= 8, 'master switch renders a visible thumb');
  assert.ok(masterOff.controlRightAligned, 'switch control aligns to the row end');
  assert.ok(masterOff.descriptionUnderLabel && masterOff.descriptionAlignedWithLabel, 'description sits under the label without indent');
  assert.ok(masterOff.verticallyCentered, 'switch control stays vertically centered with the text block');
  await page.screenshot({path: join(artifacts, 'email-settings-off.png'), fullPage: true});

  await page.evaluate(() => window.__services.setEmailPreferences('fixture-a', {
    enabled: true, commentReply: true, likes: false, newsletter: true,
  }));
  await page.waitForFunction(() => {
    const root = [...document.querySelectorAll('[data-slot="switch"]')].find(node => node.textContent?.includes('评论回复'));
    return root?.getAttribute('data-selected') === 'true' || root?.getAttribute('aria-checked') === 'true';
  });
  const replyOn = await switchMetrics(page, '评论回复');
  assert.ok(replyOn?.checked, 'comment reply switch can be on');
  assert.notEqual(replyOn?.controlBackground, 'rgba(0, 0, 0, 0)', 'checked track has a background color');
  await page.screenshot({path: join(artifacts, 'email-settings-on.png'), fullPage: true});

  await page.getByText('邮件发送已暂停。你仍可修改订阅偏好或退订。').waitFor();
  await page.evaluate(() => window.__services.setEmailPreferences('fixture-a', {commentReplyDeliveryEnabled: true}));
  await page.getByText('目前仅发送评论回复邮件，其他选项只保存偏好。').waitFor();
  assert.equal(await page.getByText(/邮件发送已暂停/).count(), 0);
  await page.evaluate(() => window.__services.setEmailPreferences('fixture-a', {emailDisabled: true}));
  await page.getByRole('alert').filter({hasText: '邮件通知已暂停'}).waitFor();
  const disabled = await page.locator('[data-slot="switch"]').filter({hasText: '评论回复'}).evaluate(node => node.getAttribute('data-disabled') === 'true' || node.matches(':disabled'));
  assert.equal(disabled, true, 'category switches disable when email is suspended');
  await page.screenshot({path: join(artifacts, 'email-settings-disabled.png'), fullPage: true});

  await page.evaluate(() => window.__readerAuth.switchSession('fixture-author', 'session-author'));
  await myTab(page, '邮件通知').click();
  await page.locator('[data-slot="switch"]').filter({hasText: '新评论'}).waitFor();
  assert.equal(await page.locator('[data-slot="switch"]').filter({hasText: '新评论'}).count(), 1, 'site admin sees new comment switch');
  await page.evaluate(() => window.__readerAuth.switchSession('fixture-a', 'session-a'));
  await myTab(page, '邮件通知').click();
  assert.equal(await page.locator('[data-slot="switch"]').filter({hasText: '新评论'}).count(), 0, 'non-admin does not see new comment switch');

  console.log('Email settings UI: native HeroUI switches render with track/thumb in the real assistant panel.');
  const linkPage = await context.newPage();
  linkPage.setDefaultTimeout(8000);
  const fixtureUrl = new URL('/tests/fixtures/services-ui.html', base).href;
  const openLink = query => linkPage.goto(fixtureUrl + '?view=unsubscribe&anonymous=true&' + query);
  const writes = () => linkPage.evaluate(() => window.__services.getState().writes);
  const optOut = name => linkPage.getByRole('button',{name,exact:true});
  for (const query of ['token=test-reader&category=unknown','token=test-reader&category=',
    'token=test-reader&category=likes&category=likes','token=test-reader&token=test-reader','token=missing']) {
    await openLink(query);
    await linkPage.getByRole('alert').filter({hasText:'退订链接无效或已过期。'}).waitFor();
    assert.deepEqual(await writes(),[]);
  }
  await openLink('token=test-reader');
  await optOut('退订全部').waitFor();
  assert.equal(await linkPage.getByText(/^确认退订/).count(),0);
  assert.deepEqual(await writes(),[]);
  await optOut('退订全部').click();
  await linkPage.getByText('已退订全部邮件通知。').waitFor();
  assert.deepEqual((await writes()).map(write=>write.args),[{token:'test-reader',all:true}]);
  for (const [key,label] of [['likes','点赞'],['newComment','新评论'],['newsletter','Newsletter']]) {
    await openLink('token=test-reader&category='+key);
    const button = optOut('确认退订「'+label+'」');
    await button.waitFor();
    assert.deepEqual(await writes(),[]);
    await button.click();
    await linkPage.getByText('已退订「'+label+'」邮件。').waitFor();
    assert.deepEqual((await writes()).map(write=>write.args),[{token:'test-reader',category:key}]);
  }
  await openLink('token=test-reader&category=commentReply');
  await optOut('确认退订「评论回复」').waitFor();
  await linkPage.evaluate(() => window.__services.setEmailPreferences('fixture-a',{enabled:true,commentReply:true}));
  await linkPage.locator('[data-slot="switch"][data-selected="true"]').filter({hasText: '评论回复'}).waitFor();
  assert.equal(new URL(linkPage.url()).search,'');
  assert.deepEqual(await writes(),[],'GET and reactive reads must not change subscriptions');
  assert.deepEqual(await linkPage.evaluate(()=>window.__services.getState().clientLifecycle),[], 'No Clerk login on the token page');
  await optOut('确认退订「评论回复」').click();
  await linkPage.getByText('已退订「评论回复」邮件。', {exact: true}).waitFor();
  await linkPage.evaluate(() => window.__services.setEmailPreferences('fixture-a', {enabled: true, commentReply: true}));
  await linkPage.locator('[data-slot="switch"][data-selected="true"]').filter({hasText: '评论回复'}).waitFor();
  assert.equal(await linkPage.evaluate(() => window.__services.getState().writes.filter(
    entry => entry.name === 'emailPreferences:unsubscribeByToken').length), 1, 'Reactive updates must not replay an unsubscribe');

  await linkPage.setViewportSize({width: 390, height: 360});
  await linkPage.goto(fixtureUrl + '?view=comments&anonymous=true&bookStyles=true#comment-email_reply');
  const login = linkPage.getByRole('button', {name: '登录 / 注册', exact: true});
  await login.waitFor();
  await linkPage.waitForFunction(() => document.querySelector('.blog-comments__signin').getBoundingClientRect().bottom <= innerHeight + 1);
  await linkPage.evaluate(() => {
    const comments = window.__services.getState().comments;
    comments.unshift({...comments[0], id: 'email_reply', parentId: comments[0].id, body: '邮件中的目标回复'});
  });
  await login.click();
  await linkPage.waitForFunction(() => document.activeElement?.id === 'comment-email_reply');
  assert.equal(new URL(linkPage.url()).hash, '#comment-email_reply');
  assert.match(await linkPage.locator('#comment-email_reply').innerText(), /邮件中的目标回复/);
  console.log('Email links: one unsubscribe write, guest prompt visible, login retains hash and focuses the reply.');
  await context.close();
  await browser.close();
} finally {
  await server.close();
  await rm(cacheDir, {recursive: true, force: true});
}
