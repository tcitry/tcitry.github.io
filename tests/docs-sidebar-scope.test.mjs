import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { flattenNavigation, scopeNavigationForPage, sidebarLinkKeys } from '../src/components/book/helpers.ts';
import { assertDocsSidebarScope, docsSidebarLinkKeys } from '../scripts/lib/docs-sidebar.mjs';

const page = (id, title, overrides = {}) => ({
  id, title, url: overrides.url || `/${id}/`, html: overrides.html ?? '<p>body</p>',
  kind: overrides.kind || 'page', hidden: overrides.hidden ?? false, collapse: overrides.collapse ?? false,
  params: overrides.params || {},
});
const leaf = (id, title, url) => ({ page: page(id, title, { url }), children: [] });
const section = (id, title, children, overrides = {}) => ({
  page: page(id, title, { kind: 'section', collapse: true, html: '', url: overrides.url, params: overrides.params, hidden: overrides.hidden }),
  children,
});
const shape = nodes => nodes.map(node => ({ id: node.page.id, children: shape(node.children) }));

const rate = leaf('rate-limit', 'Rate Limiting API', '/docs/Cloudflare/cloudflare-workers-rate-limiting-api/');
const runtime = leaf('runtime', 'Workers 运行时', '/docs/Cloudflare/workers-runtime/');
const overview = leaf('cf-overview', '文档导航', '/docs/Cloudflare/00-overview/');
const durableArticle = leaf('do-article', 'Durable Objects 指南', '/docs/Cloudflare/durable-objects/');
const workers = section('workers', 'Workers 与开发工具', [runtime, rate], { url: '/docs/Cloudflare/workers/' });
const durable = section('durable', 'Durable Objects', [durableArticle], { url: '/docs/Cloudflare/durable-objects-section/' });
const workflows = section('workflows', 'Workflows', [leaf('wf', 'Workflows 指南', '/docs/Cloudflare/workflows/')], { url: '/docs/Cloudflare/workflows-section/' });
const cloudflare = section('cloudflare', 'Cloudflare', [overview, workers, durable, workflows], { url: '/docs/Cloudflare/' });
const awesomeFrontend = leaf('awesome-frontend', '好用的前端工具', '/docs/Awesome/awesome-frontend/');
const awesomeOverview = leaf('awesome-overview', 'Overview', '/docs/Awesome/00-overview/');
const awesomeNested = section('awesome-nested', '更多清单', [leaf('awesome-extra', '额外清单')]);
const awesome = section('awesome', 'Awesome', [awesomeOverview, awesomeFrontend, awesomeNested], { url: '/docs/Awesome/' });
const ai = section('ai', 'AI', [leaf('ai-article', 'AI 文章', '/docs/AI/article/')], { url: '/docs/AI/' });
const tree = [ai, awesome, cloudflare];

test('a three-level docs page keeps the ancestor overview, the active section, and its sibling articles', () => {
  const scoped = scopeNavigationForPage(tree, rate.page);
  assert.deepEqual(shape(scoped), [{
    id: 'cloudflare',
    children: [
      { id: 'cf-overview', children: [] },
      { id: 'workers', children: [{ id: 'runtime', children: [] }, { id: 'rate-limit', children: [] }] },
    ],
  }]);
  const labels = sidebarLinkKeys(scoped).map(key => key.split('\n')[1]);
  assert.deepEqual(labels, ['Cloudflare', '文档导航', 'Workers 与开发工具', 'Workers 运行时', 'Rate Limiting API']);
  assert.ok(!labels.includes('AI') && !labels.includes('Awesome'));
  assert.ok(!labels.includes('Durable Objects') && !labels.includes('Workflows'));
});

test('a two-level docs page keeps sibling articles and drops other roots and sibling sections', () => {
  assert.deepEqual(shape(scopeNavigationForPage(tree, awesomeFrontend.page)), [{
    id: 'awesome',
    children: [{ id: 'awesome-overview', children: [] }, { id: 'awesome-frontend', children: [] }],
  }]);
});

test('an ancestor overview page keeps that folder’s leaf pages only', () => {
  assert.deepEqual(shape(scopeNavigationForPage(tree, overview.page)), [{
    id: 'cloudflare',
    children: [{ id: 'cf-overview', children: [] }],
  }]);
});

test('pages outside the docs tree, including the docs index, render no docs sidebar', () => {
  for (const id of ['home', 'post', 'docs', 'archives', 'weekly', '']) {
    assert.deepEqual(scopeNavigationForPage(tree, { id }), []);
  }
});

test('the current section keeps its own leaves, or empty child sections when it has no leaves', () => {
  assert.deepEqual(shape(scopeNavigationForPage(tree, cloudflare.page)), [{
    id: 'cloudflare',
    children: [{ id: 'cf-overview', children: [] }],
  }]);
  assert.deepEqual(shape(scopeNavigationForPage(tree, workers.page)), [{
    id: 'cloudflare',
    children: [
      { id: 'cf-overview', children: [] },
      { id: 'workers', children: [{ id: 'runtime', children: [] }, { id: 'rate-limit', children: [] }] },
    ],
  }]);
  const bare = section('bare', 'Bare', [
    section('left', 'Left', [leaf('left-article', 'Left')]),
    section('right', 'Right', [leaf('right-article', 'Right')]),
  ]);
  assert.deepEqual(shape(scopeNavigationForPage([bare], bare.page)), [{
    id: 'bare',
    children: [{ id: 'left', children: [] }, { id: 'right', children: [] }],
  }]);
});

test('deeper branches keep each ancestor’s leaf pages and only the active child section', () => {
  const toolA = leaf('tool-a', 'Tool A');
  const toolB = leaf('tool-b', 'Tool B');
  const nested = section('nested', 'Nested', [leaf('nested-article', 'Nested article')]);
  const tools = section('tools', 'Tools', [toolA, nested, toolB]);
  const other = section('other', 'Other', [leaf('other-article', 'Other')]);
  const workersOverview = leaf('workers-overview', 'Workers Overview');
  const workersDeep = section('workers', 'Workers 与开发工具', [workersOverview, tools, other]);
  const root = section('cloudflare', 'Cloudflare', [overview, workersDeep, durable]);
  assert.deepEqual(shape(scopeNavigationForPage([ai, root], toolA.page)), [{
    id: 'cloudflare',
    children: [
      { id: 'cf-overview', children: [] },
      {
        id: 'workers',
        children: [
          { id: 'workers-overview', children: [] },
          { id: 'tools', children: [{ id: 'tool-a', children: [] }, { id: 'tool-b', children: [] }] },
        ],
      },
    ],
  }]);
  assert.deepEqual(shape(scopeNavigationForPage([root], workersOverview.page)), [{
    id: 'cloudflare',
    children: [
      { id: 'cf-overview', children: [] },
      { id: 'workers', children: [{ id: 'workers-overview', children: [] }] },
    ],
  }]);
});

test('scoping copies the branch and leaves the shared navigation tree unchanged', () => {
  const before = JSON.stringify(shape(tree));
  const scoped = scopeNavigationForPage(tree, rate.page);
  scoped[0].children.push(section('extra', 'Extra', []));
  assert.equal(JSON.stringify(shape(tree)), before);
  assert.equal(workers.children.length, 2);
  assert.equal(cloudflare.children.length, 4);
});

test('previous and next still walk the full docs order, including pages outside the scoped branch', () => {
  const docs = flattenNavigation(tree);
  const index = docs.findIndex(item => item.id === 'rate-limit');
  assert.equal(docs[index - 1].id, 'runtime');
  assert.equal(docs[index + 1].id, 'do-article');
  const visible = new Set(sidebarLinkKeys(scopeNavigationForPage(tree, rate.page)).map(key => key.split('\n')[0]).filter(Boolean));
  assert.equal(visible.has(docs[index + 1].url), false);
  assert.equal(visible.has(rate.page.url), true);
});

test('sidebar keys use the same label and href rules as the theme tree', () => {
  const linked = leaf('linked', 'Title', '/docs/linked/');
  linked.page.params = { linkTitle: '短标题', bookHref: 'https://example.test/docs' };
  const hidden = leaf('hidden', 'Hidden', '/docs/hidden/');
  hidden.page.hidden = true;
  const empty = leaf('empty', 'Empty', '/docs/empty/');
  empty.page.html = '';
  const button = section('folder', 'Folder', [linked, hidden, empty]);
  assert.deepEqual(sidebarLinkKeys([button]), ['\nFolder', 'https://example.test/docs\n短标题']);
});

test('rendered docs sidebar ignores the site menu, footer, and article body', () => {
  const html = `<!doctype html><nav aria-label="主导航"><h2><a href="/">LYon's Blog</a></h2>
    <ul><li><a href="/archives/">Archives</a></li><li><a href="/docs/">Docs</a></li></ul><hr>
    <ul><li><a role="button">Cloudflare</a><ul>
      <li><a href="/docs/Cloudflare/00-overview/">文档导航</a></li>
      <li><a role="button">Workers 与开发工具</a><ul>
        <li><a href="/docs/Cloudflare/workers-runtime/">Workers 运行时</a></li>
        <li><a href="/docs/Cloudflare/cloudflare-workers-rate-limiting-api/"><img alt="">Rate Limiting API</a></li>
      </ul></li>
    </ul></li></ul></nav>
    <footer class="book-footer"><nav data-docs-related><a href="/docs/">文档</a><a href="/docs/AI/article/">AI 文章</a></nav><a href="/docs/AI/other/" rel="next">下一篇</a></footer>
    <main><a href="/docs/Cloudflare/durable-objects/">Durable Objects</a></main>`;
  assert.deepEqual(docsSidebarLinkKeys(html), sidebarLinkKeys(scopeNavigationForPage(tree, rate.page)));
  assert.deepEqual(docsSidebarLinkKeys(html.replace(/<ul><li><a role="button">[\s\S]*<\/ul>\s*<\/nav>/, '<ul></ul></nav>')), []);
  assert.throws(() => assertDocsSidebarScope(html.replace('Cloudflare', 'AI'), sidebarLinkKeys(scopeNavigationForPage(tree, rate.page)), '/docs/Cloudflare/cloudflare-workers-rate-limiting-api/'), /active branch: \/docs\/Cloudflare\/cloudflare-workers-rate-limiting-api\//);
  assert.throws(() => docsSidebarLinkKeys('<nav></nav>', '/'), /Docs sidebar nav missing: \//);
});

test('BookLayout scopes the sidebar and keeps previous/next on the unscoped docs order', () => {
  const layout = readFileSync(new URL('../src/layouts/BookLayout.astro', import.meta.url), 'utf8');
  assert.match(layout, /const docs = flattenNavigation\(navigation\);/);
  assert.match(layout, /const previous = index >= 0 \? pageLink\(docs\[index - 1\]\) : undefined;/);
  assert.match(layout, /const next = index >= 0 \? pageLink\(docs\[index \+ 1\]\) : undefined;/);
  assert.match(layout, /navigation=\{toNavigation\(scopeNavigationForPage\(navigation, page\)\)\}/);
  assert.doesNotMatch(layout, /flattenNavigation\(scopeNavigationForPage/);
});
