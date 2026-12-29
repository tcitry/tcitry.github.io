import assert from 'node:assert/strict';
import {mkdtemp, mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createServer} from 'vite';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';
import {chromium} from 'playwright';
import {herouiProAliases, installHeroUiProCssStubs} from '../fixtures/heroui-pro-test-stubs.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const artifacts = process.env.BLOG_SCREENSHOT_DIR ?? join(tmpdir(), 'blog-annotation-fixtures');
await mkdir(artifacts, {recursive: true});
await installHeroUiProCssStubs();
const cacheDir = await mkdtemp(join(tmpdir(), 'text-annotations-vite-'));
const stub = fileURLToPath(new URL('../fixtures/heroui-pro-stub.tsx', import.meta.url));
const server = await createServer({
  root, configFile: false, envDir: false, publicDir: false, cacheDir,
  plugins: [react(), tailwind()],
  optimizeDeps: {entries: ['tests/fixtures/text-annotations.html', 'tests/fixtures/text-annotations-ui.html']},
  resolve: {alias: [
    {find: /^convex\/react$/, replacement: fileURLToPath(new URL('../fixtures/reader-convex.ts', import.meta.url))},
    ...herouiProAliases(stub),
  ]},
  server: {host: '127.0.0.1', port: 0},
  logLevel: 'warn',
});

/** Launcher and sidebar-edge fans share one quarter-circle: equal radius, 45° steps. */
function assertFanArc(buttons, origin, anchorRadius, label) {
  const placed = buttons.filter(button => button.action !== 'clear-highlight').map(button => {
    const dx = button.x + button.width / 2 - origin.x;
    const dy = button.y + button.height / 2 - origin.y;
    return {action: button.action, radius: Math.hypot(dx, dy), angle: Math.atan2(-dy, dx) * 180 / Math.PI};
  });
  assert.deepEqual(placed.map(button => button.action), ['highlight', 'note', 'ask-ai'], `${label} fan order`);
  const radii = placed.map(button => button.radius);
  const radius = radii.reduce((sum, value) => sum + value, 0) / radii.length;
  assert.ok(radii.every(value => Math.abs(value - radius) < 1.5), `${label} radii differ (${radii.map(value => value.toFixed(1)).join(', ')})`);
  const buttonRadius = buttons[0].width / 2;
  assert.ok(radius > anchorRadius + buttonRadius + 12, `${label} fan sticks to the anchor (${radius.toFixed(1)}px)`);
  const expected = {highlight: 180, note: 135, 'ask-ai': 90};
  for (const button of placed) {
    const delta = Math.abs(((button.angle - expected[button.action]) % 360 + 540) % 360 - 180);
    assert.ok(delta < 2, `${label} ${button.action} angle ${button.angle.toFixed(1)}° is off the quarter arc`);
  }
}

async function selectText(page, selector, quote) {
  await page.locator(selector).evaluate((element, quote) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node) {
      const start = node.textContent?.indexOf(quote) ?? -1;
      if (start >= 0) {
        const range = document.createRange();
        range.setStart(node, start);
        range.setEnd(node, start + quote.length);
        const selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        return;
      }
      node = walker.nextNode();
    }
    throw new Error(`missing ${quote}`);
  }, quote);
}

let browser;
try {
  await server.listen();
  const base = server.resolvedUrls.local[0];
  browser = await chromium.launch({headless: true});
  const context = await browser.newContext({viewport: {width: 1100, height: 800}, serviceWorkers: 'block'});
  await context.route('**/*', route => new URL(route.request().url()).origin === new URL(base).origin ? route.continue() : route.abort());
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(new URL('/tests/fixtures/text-annotations.html', base).href);
  await page.locator('[data-chat-launcher]').waitFor();

  await selectText(page, '#code', 'npm');
  await page.waitForTimeout(200);
  assert.equal(await page.locator('[data-selection-tools][data-open]').count(), 0, 'Code selections do not open the tools');

  await selectText(page, '#sentence', '统一入口');
  const highlightTool = page.locator('[data-selection-action="highlight"]');
  await highlightTool.waitFor();
  await page.locator('[data-chat-launcher][data-selection-active]').waitFor();
  await page.waitForFunction(() => [...document.querySelectorAll('[data-selection-tools] button:not([hidden])')].every(button => {
    const style = getComputedStyle(button);
    return style.opacity === '1' && !button.getAnimations().some(animation => animation.playState === 'running');
  }));
  const fan = await page.locator('[data-selection-tools] button:not([hidden])').evaluateAll(buttons => buttons.map(button => {
    const box = button.getBoundingClientRect();
    return {action: button.getAttribute('data-selection-action'), x: box.x, y: box.y, width: box.width, height: box.height, opacity: getComputedStyle(button).opacity};
  }));
  assert.deepEqual(fan.map(item => item.action), ['highlight', 'note', 'ask-ai']);
  assert.equal(await page.locator('[data-selection-action="underline"]').count(), 0);
  assert.equal(await page.locator('[data-selection-action="clear-highlight"]').count(), 1);
  assert.equal(await page.locator('[data-selection-action="clear-highlight"]').getAttribute('hidden'), '');
  assert.ok(fan.every(item => Number(item.opacity) > 0.9), 'Fanned tools are visible');
  assert.deepEqual(await page.locator('[data-selection-tools] button:not([hidden])').evaluateAll(buttons => buttons.map(button => button.innerText)), ['', '', '']);
  const ask = fan.find(item => item.action === 'ask-ai');
  const noteButton = fan.find(item => item.action === 'note');
  const highlightButton = fan.find(item => item.action === 'highlight');
  assert.ok(ask && noteButton && highlightButton);
  assert.ok(ask.y < noteButton.y && ask.y < highlightButton.y, 'Ask AI sits above highlight and note');
  for (let i = 0; i < fan.length; i++) {
    for (let j = i + 1; j < fan.length; j++) {
      const gap = Math.hypot(fan[i].x - fan[j].x, fan[i].y - fan[j].y);
      assert.ok(gap >= 42, `${fan[i].action} overlaps ${fan[j].action} (${gap}px)`);
    }
  }
  const launcher = await page.locator('[data-chat-launcher]').boundingBox();
  assert.ok(launcher);
  assert.ok(fan.every(item => item.x < launcher.x + launcher.width), 'Tools stay on the page side of the avatar');
  assertFanArc(fan, {x: launcher.x + launcher.width / 2, y: launcher.y + launcher.height / 2}, launcher.width / 2, 'launcher');
  await page.getByRole('button', {name: '高亮'}).hover();
  await page.waitForFunction(() => {
    const tip = document.querySelector('[data-selection-action="highlight"] .blog-chat-widget__tooltip');
    const style = tip && getComputedStyle(tip);
    return style && style.visibility === 'visible' && Number(style.opacity) > 0.9;
  });
  await page.screenshot({path: `${artifacts}/selection-tools.png`});

  await page.getByRole('button', {name: '高亮'}).click();
  await page.waitForFunction(() => window.__annotations.actions.length === 1);
  const action = await page.evaluate(() => window.__annotations.actions[0]);
  assert.equal(action.type, 'highlight');
  assert.equal(action.quote, '统一入口');
  assert.equal(action.pathname, '/docs/vite-plus/');
  assert.equal(action.title, 'Vite+');
  assert.match(action.prefix, /Web /);
  await highlightTool.waitFor({state: 'hidden'});

  await page.evaluate(() => {
    window.__annotations.paint([
      {...window.__annotations.actions[0], id: 'mark-1'},
      {id: 'mark-2', type: 'highlight', quote: '统一入口', prefix: '第二个', suffix: '，用来'},
      {id: 'mark-3', type: 'note', quote: 'Vitest', prefix: '和 ', suffix: ' 放在', note: '先看测试命令'},
      {id: 'mark-old', type: 'underline', quote: 'Rolldown', prefix: 'Vite、', suffix: ' 和'},
    ]);
  });
  await page.locator('#sentence mark.reader-annotation--highlight').waitFor();
  assert.equal(await page.locator('#sentence mark.reader-annotation--highlight').innerText(), '统一入口');
  assert.equal(await page.locator('#again mark.reader-annotation--highlight').innerText(), '统一入口');
  assert.equal(await page.locator('mark.reader-annotation--underline').count(), 0, 'Underline rows are not painted');
  const note = page.locator('mark.reader-annotation--note.reader-annotation--anchor');
  assert.equal(await note.innerText(), 'Vitest');
  assert.equal(await note.getAttribute('id'), 'annotation-mark-3');
  await page.screenshot({path: `${artifacts}/annotation-marks.png`});

  await page.locator('#again mark.reader-annotation--highlight').click();
  const clearTool = page.getByRole('button', {name: '取消高亮'});
  await clearTool.waitFor();
  assert.equal(await page.locator('[data-note-preview]').getAttribute('hidden'), '');
  assert.equal(await page.locator('[data-selection-action="open-note"]').getAttribute('hidden'), '');
  assert.equal(await page.locator('[data-selection-tools]').getAttribute('data-anchor'), 'mark');
  assert.equal(await highlightTool.getAttribute('hidden'), '');
  assert.equal(await page.locator('[data-selection-action="note"]').getAttribute('hidden'), '');
  assert.equal(await page.locator('[data-selection-action="ask-ai"]').getAttribute('hidden'), '');
  const clearBox = await clearTool.boundingBox();
  const markBox = await page.locator('#again mark.reader-annotation--highlight').boundingBox();
  assert.ok(clearBox && markBox);
  assert.ok(Math.abs((clearBox.x + clearBox.width / 2) - (markBox.x + Math.min(markBox.width / 2, 48))) < 24, 'Cancel sits near the highlight');
  assert.ok(clearBox.y + clearBox.height <= markBox.y + 8, 'Cancel sits above the highlight');
  await page.screenshot({path: `${artifacts}/cancel-highlight.png`});
  await clearTool.click();
  await page.waitForFunction(() => window.__annotations.clears.length === 1);
  assert.deepEqual(await page.evaluate(() => window.__annotations.clears[0]), {id: 'mark-2'});
  await clearTool.waitFor({state: 'hidden'});

  await selectText(page, '#again', '统一入口');
  await highlightTool.waitFor();
  await clearTool.waitFor();
  await page.locator('[data-selection-action="ask-ai"]').waitFor();
  assert.equal(await page.locator('[data-selection-tools]').getAttribute('data-anchor'), 'launcher');
  await page.waitForFunction(() => [...document.querySelectorAll('[data-selection-tools] button:not([hidden])')].every(button => {
    const style = getComputedStyle(button);
    return style.opacity === '1' && !button.getAnimations().some(animation => animation.playState === 'running');
  }));
  const overlapFan = await page.locator('[data-selection-tools] button:not([hidden])').evaluateAll(buttons => buttons.map(button => {
    const box = button.getBoundingClientRect();
    return {action: button.getAttribute('data-selection-action'), x: box.x, y: box.y};
  }));
  assert.deepEqual(overlapFan.map(item => item.action), ['highlight', 'note', 'ask-ai', 'clear-highlight']);
  for (let i = 0; i < overlapFan.length; i++) {
    for (let j = i + 1; j < overlapFan.length; j++) {
      const gap = Math.hypot(overlapFan[i].x - overlapFan[j].x, overlapFan[i].y - overlapFan[j].y);
      assert.ok(gap >= 42, `${overlapFan[i].action} overlaps ${overlapFan[j].action} (${gap}px)`);
    }
  }
  await page.screenshot({path: `${artifacts}/selection-tools-with-clear.png`});
  await page.keyboard.press('Escape');
  await highlightTool.waitFor({state: 'hidden'});
  assert.equal(await page.evaluate(() => getSelection().isCollapsed), true);

  await page.locator('mark.reader-annotation--note').click();
  const notePreview = page.locator('[data-note-preview]');
  await notePreview.waitFor();
  assert.equal(await page.locator('[data-note-preview-body]').innerText(), '先看测试命令');
  assert.equal(await page.locator('[data-selection-action="highlight"]').getAttribute('hidden'), '');
  assert.equal(await page.locator('[data-selection-action="note"]').getAttribute('hidden'), '');
  assert.equal(await page.locator('[data-selection-action="ask-ai"]').getAttribute('hidden'), '');
  assert.equal(await page.locator('[data-selection-action="clear-highlight"]').getAttribute('hidden'), '');
  const openNote = page.getByRole('button', {name: '在笔记列表中查看'});
  await openNote.waitFor();
  const previewBox = await notePreview.boundingBox();
  const noteMarkBox = await page.locator('mark.reader-annotation--note').boundingBox();
  const noteViewport = page.viewportSize();
  assert.ok(previewBox && noteMarkBox && noteViewport);
  assert.ok(previewBox.x >= 0 && previewBox.x + previewBox.width <= noteViewport.width + 1, 'Note preview stays inside the viewport');
  assert.ok(previewBox.y >= 0 && previewBox.y + previewBox.height <= noteViewport.height, 'Note preview stays inside the viewport');
  await page.screenshot({path: `${artifacts}/note-preview.png`});
  await openNote.click();
  await page.waitForFunction(() => window.__annotations.opens.length === 1);
  assert.deepEqual(await page.evaluate(() => window.__annotations.opens[0]), {id: 'mark-3'});
  await notePreview.waitFor({state: 'hidden'});

  await selectText(page, '#again', '区分');
  await highlightTool.waitFor();
  await page.locator('#outside').click();
  await highlightTool.waitFor({state: 'hidden'});

  await selectText(page, '#sentence', 'Vitest');
  await page.getByRole('button', {name: '问 AI'}).click();
  await page.waitForFunction(() => window.__annotations.actions.some(action => action.type === 'ask-ai'));
  const asked = await page.evaluate(() => window.__annotations.actions.find(action => action.type === 'ask-ai'));
  assert.equal(asked.type, 'ask-ai');
  assert.equal(asked.quote, 'Vitest');
  assert.equal(asked.pathname, '/docs/vite-plus/');
  assert.equal(asked.title, 'Vite+');
  assert.equal(await page.locator('[data-selection-action="ask-ai"]').count(), 1);
  await page.locator('[data-selection-action="ask-ai"]').waitFor({state: 'hidden'});

  for (const selector of ['#sentence', '#with-code', '#again']) {
    await page.locator(selector).click({clickCount: 3});
    await highlightTool.waitFor();
    const selected = await page.evaluate(() => getSelection().toString().replace(/\s+/g, ''));
    assert.ok(selected.length > 8, `${selector} triple-click keeps a paragraph selection, got ${selected}`);
    await page.keyboard.press('Escape');
    await highlightTool.waitFor({state: 'hidden'});
  }

  await page.evaluate(() => {
    document.documentElement.classList.add('blog-chat-sidebar-open');
    document.documentElement.style.setProperty('--blog-chat-sidebar-width', '440px');
    const close = document.querySelector('[data-chat-close]');
    close.hidden = false;
    close.style.position = 'fixed';
    close.style.top = '50%';
    close.style.right = '440px';
    close.style.transform = 'translateY(-50%)';
    close.style.width = '1.5rem';
    close.style.height = '3.5rem';
  });
  await selectText(page, '#sentence', 'Rolldown');
  await highlightTool.waitFor();
  await page.locator('[data-chat-close][data-selection-active]').waitFor();
  assert.equal(await page.locator('[data-chat-launcher][data-selection-active]').count(), 0, 'Open sidebar does not wake the bottom launcher');
  assert.equal(await page.locator('[data-selection-tools]').getAttribute('data-anchor'), 'edge');
  await page.waitForFunction(() => [...document.querySelectorAll('[data-selection-tools] button:not([hidden])')].every(button => {
    const style = getComputedStyle(button);
    return style.opacity === '1' && !button.getAnimations().some(animation => animation.playState === 'running');
  }));
  const edgeButtons = await page.locator('[data-selection-tools] button:not([hidden])').evaluateAll(buttons => buttons.map(button => {
    const box = button.getBoundingClientRect();
    return {action: button.getAttribute('data-selection-action'), x: box.x, y: box.y, width: box.width, height: box.height};
  }));
  const edgeAnchor = await page.locator('[data-chat-close]').boundingBox();
  const viewport = page.viewportSize();
  assert.ok(edgeAnchor && viewport);
  assertFanArc(edgeButtons, {x: edgeAnchor.x + edgeAnchor.width / 2, y: edgeAnchor.y + edgeAnchor.height / 2}, Math.max(edgeAnchor.width, edgeAnchor.height) / 2, 'edge');
  const edgeFan = edgeButtons.find(button => button.action === 'highlight');
  assert.ok(edgeFan);
  assert.ok(edgeFan.y < viewport.height * 0.72, 'Edge fan is not stuck at the bottom launcher');
  assert.ok(Math.abs((edgeFan.y + edgeFan.height / 2) - viewport.height / 2) < 220, 'Edge fan stays near the fold control');
  await page.screenshot({path: `${artifacts}/selection-tools-sidebar.png`});
  await page.keyboard.press('Escape');

  const notes = await context.newPage();
  notes.on('pageerror', error => errors.push(error.message));
  await notes.goto(new URL('/tests/fixtures/text-annotations-ui.html', base).href);
  await notes.getByText('还没有高亮或笔记。').waitFor();
  assert.equal(await notes.getByRole('radio', {name: '划线'}).count(), 0);
  await notes.evaluate(() => {
    window.__readerFixture.setTextAnnotations([
      {id: 'ann-1', pathname: '/docs/fixture/', title: '本页', type: 'highlight', quote: '统一入口', prefix: '', suffix: '', note: null, updatedAt: Date.UTC(2026, 9, 28)},
      {id: 'ann-2', pathname: '/docs/other/', title: '另一篇', type: 'highlight', quote: '高亮一句', prefix: '', suffix: '', note: null, updatedAt: Date.UTC(2026, 9, 27)},
      {id: 'ann-3', pathname: '/docs/fixture/', title: '本页', type: 'note', quote: '写下来', prefix: '', suffix: '', note: '记住测试命令', updatedAt: Date.UTC(2026, 9, 26)},
    ]);
  });
  await notes.getByText('高亮一句').waitFor();
  await notes.getByText('记住测试命令').waitFor();
  await notes.getByRole('radio', {name: '高亮'}).click();
  await notes.locator('[data-annotation-filter="highlight"]').waitFor();
  assert.equal(await notes.getByText('高亮一句').count(), 1);
  assert.equal(await notes.locator('[data-annotation-list]').getByText('写下来').count(), 0);
  await notes.getByRole('link', {name: /统一入口/}).click();
  await notes.waitForFunction(() => document.querySelector('#annotation-ann-1')?.classList.contains('reader-annotation--target'));
  await notes.evaluate(() => {
    document.documentElement.dataset.pendingAnnotation = 'ann-3';
    document.dispatchEvent(new CustomEvent('blog:focus-annotation', {detail: {id: 'ann-3'}}));
  });
  await notes.locator('[data-annotation-filter="note"]').waitFor();
  const focusedNote = notes.locator('[data-annotation-item="ann-3"][data-annotation-current="true"]');
  await focusedNote.waitFor();
  assert.match(await focusedNote.innerText(), /记住测试命令/);
  await notes.getByRole('radio', {name: '笔记'}).click();
  await notes.getByText('记住测试命令').waitFor();
  await notes.getByRole('link', {name: /写下来/}).click();
  await notes.waitForFunction(() => {
    const mark = document.querySelector('#annotation-ann-3');
    if (!mark?.classList.contains('reader-annotation--target')) return false;
    const box = mark.getBoundingClientRect();
    return box.top >= 0 && box.bottom <= window.innerHeight && box.height > 0;
  });
  await notes.screenshot({path: `${artifacts}/notes-panel.png`});
  await notes.getByRole('button', {name: '删除这条笔记'}).click();
  await notes.getByText('还没有笔记。').waitFor();
  assert.equal(errors.length, 0, errors.join('\n'));
  await context.close();
} finally {
  await browser?.close();
  await server.close();
}
