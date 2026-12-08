import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { flattenNavigation, navigationHref, sidebarLinkKeys } from '../src/components/book/helpers.ts';
import { docsSectionRoot, isDocsBranchPage, isPathWithin, isPostArticle, scopeDocsNavigation } from '../src/lib/docs-navigation.mjs';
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
const ids = nodes => shape(nodes);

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
const fullShape = ids(tree);

test('a docs page keeps the entire top-level section and drops every other root', () => {
  const scoped = scopeDocsNavigation(tree, rate.page);
  assert.deepEqual(ids(scoped), ids([cloudflare]));
  const labels = sidebarLinkKeys(scoped).map(key => key.split('\n')[1]);
  assert.ok(labels.includes('Cloudflare') && labels.includes('Workers 与开发工具') && labels.includes('Durable Objects') && labels.includes('Workflows'));
  assert.ok(!labels.includes('AI') && !labels.includes('Awesome'));
});

test('App and Apple stay on opposite sides of the path-segment boundary', () => {
  assert.equal(docsSectionRoot('/docs/Apple/SwiftUI/Layout/TabView/'), '/docs/Apple/');
  assert.equal(docsSectionRoot('/docs/Apple/AppKit/'), '/docs/Apple/');
  assert.equal(docsSectionRoot('/docs/App/ios/settings/'), '/docs/App/');
  assert.equal(docsSectionRoot('/posts/relocated/'), '');
  assert.equal(isPathWithin('/docs/Apple/', '/docs/Apple'), true);
  assert.equal(isPathWithin('/docs/Apple/SwiftUI/Layout/TabView/', '/docs/Apple/'), true);
  assert.equal(isPathWithin('/docs/App/OnceOne-Privacy-Policy/', '/docs/App'), true);
  assert.equal(isPathWithin('/docs/App/ios/settings/', '/docs/App/'), true);
  assert.equal(isPathWithin('/docs/Apple/', '/docs/App'), false);
  assert.equal(isPathWithin('/docs/Apple/SwiftUI/', '/docs/App/'), false);
  assert.equal(isPathWithin('/docs/Apple/AppKit/', '/docs/App'), false);
  assert.equal(isPathWithin('/docs/App/', '/docs/Apple/'), false);
  assert.equal(isPathWithin('/docs/App/OnceOne-Privacy-Policy/', '/docs/Apple'), false);
  assert.equal(isPathWithin('/docs/App/ios/settings/', '/docs/Apple/'), false);

  const privacy = leaf('privacy', 'OnceOne Privacy Policy', '/docs/App/OnceOne-Privacy-Policy/');
  const appNested = leaf('app-nested', 'App Settings', '/docs/App/ios/settings/');
  const appNotes = leaf('app-notes', 'App Notes', '/docs/App/notes/');
  const relocated = leaf('relocated', 'Relocated note', '/posts/relocated/');
  const overview = leaf('apple-overview', 'Overview', '/docs/Apple/00-overview/');
  const tab = leaf('tab', 'TabView', '/docs/Apple/SwiftUI/Layout/TabView/');
  const apple = section('apple', 'Apple', [overview, tab, privacy], { url: '/docs/Apple/' });
  const app = section('app', 'App', [appNotes, appNested, relocated], { url: '/docs/App/' });
  const sections = [app, apple];
  const appleTree = [{ id: 'apple', children: [{ id: 'apple-overview', children: [] }, { id: 'tab', children: [] }] }];
  const appTree = [{ id: 'app', children: [
    { id: 'app-notes', children: [] },
    { id: 'app-nested', children: [] },
    { id: 'relocated', children: [] },
    { id: 'privacy', children: [] },
  ] }];

  assert.deepEqual(ids(scopeDocsNavigation(sections, apple.page)), appleTree);
  assert.deepEqual(ids(scopeDocsNavigation(sections, overview.page)), appleTree);
  assert.deepEqual(ids(scopeDocsNavigation(sections, tab.page)), appleTree);
  assert.deepEqual(ids(scopeDocsNavigation(sections, app.page)), appTree);
  assert.deepEqual(ids(scopeDocsNavigation(sections, privacy.page)), appTree);
  assert.deepEqual(ids(scopeDocsNavigation(sections, appNested.page)), appTree);
  assert.deepEqual(ids(scopeDocsNavigation(sections, { id: 'docs', url: '/docs/', kind: 'section' })), ids(sections));
  assert.equal(apple.children.some((child) => child.page.id === 'privacy'), true);
});

test('an opted-in archived document follows its source section and keeps its legacy href', () => {
  const utm = leaf('utm', 'UTM 与 SEO', '/docs/Frontend/Tooling/utm-seo/');
  utm.page.source = 'docs/SEO/utm-seo.md';
  utm.page.params.bookSectionFromSource = true;
  const seoOverview = leaf('seo-overview', 'Overview', '/docs/SEO/00-overview/');
  const seo = section('seo', 'SEO', [seoOverview, utm], { url: '/docs/SEO/' });
  const frontend = section('frontend', 'Frontend', [], { url: '/docs/Frontend/' });
  const sections = [frontend, seo];

  assert.deepEqual(ids(scopeDocsNavigation(sections, seoOverview.page)), ids([seo]));
  assert.deepEqual(ids(scopeDocsNavigation(sections, utm.page)), ids([seo]));
  assert.deepEqual(ids(scopeDocsNavigation(sections, frontend.page)), ids([frontend]));
  assert.equal(navigationHref(utm.page), '/docs/Frontend/Tooling/utm-seo/');
});

test('nested docs pages and the section index use the same top-level subtree', () => {
  assert.deepEqual(ids(scopeDocsNavigation(tree, awesomeFrontend.page)), ids([awesome]));
  assert.deepEqual(ids(scopeDocsNavigation(tree, overview.page)), ids([cloudflare]));
  assert.deepEqual(ids(scopeDocsNavigation(tree, cloudflare.page)), ids([cloudflare]));
  assert.deepEqual(ids(scopeDocsNavigation(tree, workers.page)), ids([cloudflare]));
});

test('site listings, the docs root, and the posts index render the full docs tree', () => {
  const pages = [
    { id: 'home', url: '/', kind: 'home' },
    { id: 'docs', url: '/docs/', kind: 'section' },
    { id: 'archives', url: '/archives/', kind: 'page' },
    { id: 'year', url: '/archives/2026/', kind: 'page' },
    { id: 'tags', url: '/tags/', kind: 'taxonomy' },
    { id: 'tag', url: '/tags/weekly/', kind: 'term' },
    { id: 'weekly', url: '/weekly/', kind: 'section' },
    { id: 'weekly-article', url: '/weekly/12/', kind: 'page' },
    { id: 'posts', url: '/posts/', kind: 'section' },
    { id: 'posts-page', url: '/posts/page/2/', kind: 'section' },
    { id: 'links', url: '/links/', kind: 'section' },
    { id: 'about', url: '/about/', kind: 'page' },
    { id: 'labs', url: '/labs/', kind: 'page' },
    { id: 'category-year', url: '/categories/2026/', kind: 'term' },
  ];
  for (const item of pages) {
    assert.equal(isPostArticle(item), false, item.url);
    assert.equal(isDocsBranchPage(item), false, item.url);
    assert.deepEqual(ids(scopeDocsNavigation(tree, item)), fullShape, item.url);
  }
});

test('post detail pages render no docs tree', () => {
  const post = { id: 'post', url: '/posts/hello/', kind: 'page' };
  assert.equal(isPostArticle(post), true);
  assert.deepEqual(scopeDocsNavigation(tree, post), []);
  assert.equal(isPostArticle({ id: 'posts', url: '/posts/', kind: 'section' }), false);
  assert.equal(isPostArticle({ id: 'posts-page', url: '/posts/page/2/', kind: 'page' }), false);
});

test('a docs page that sits directly under /docs/ stays visible without other roots', () => {
  const note = leaf('note', '一篇文档', '/docs/note/');
  assert.deepEqual(ids(scopeDocsNavigation([note, ai], note.page)), [{ id: 'note', children: [] }]);
});

test('scoping copies the branch and leaves the shared navigation tree unchanged', () => {
  const before = JSON.stringify(fullShape);
  const scoped = scopeDocsNavigation(tree, rate.page);
  scoped[0].children.push(section('extra', 'Extra', []));
  assert.equal(JSON.stringify(ids(tree)), before);
  assert.equal(workers.children.length, 2);
  assert.equal(cloudflare.children.length, 4);
  const full = scopeDocsNavigation(tree, { id: 'home', url: '/', kind: 'home' });
  full.pop();
  assert.equal(JSON.stringify(ids(tree)), before);
});

test('previous and next still walk the full docs order', () => {
  const docs = flattenNavigation(tree);
  const index = docs.findIndex(item => item.id === 'rate-limit');
  assert.equal(docs[index - 1].id, 'runtime');
  assert.equal(docs[index + 1].id, 'do-article');
  const visible = new Set(sidebarLinkKeys(scopeDocsNavigation(tree, rate.page)).map(key => key.split('\n')[0]).filter(Boolean));
  assert.equal(visible.has(docs[index + 1].url), true);
  assert.equal(visible.has('/docs/AI/article/'), false);
});

test('collapsed folders without authored prose stay collapse-only, and written overviews stay linked', () => {
  const linked = leaf('linked', 'Title', '/docs/linked/');
  linked.page.params = { linkTitle: '短标题', bookHref: 'https://example.test/docs' };
  const hidden = leaf('hidden', 'Hidden', '/docs/hidden/');
  hidden.page.hidden = true;
  const empty = leaf('empty', 'Empty', '/docs/empty/');
  empty.page.html = '';
  const button = section('folder', 'Folder', [linked, hidden, empty], { url: '/docs/folder/' });
  button.page.section = 'docs';
  assert.equal(navigationHref(button.page), undefined);
  assert.deepEqual(sidebarLinkKeys([button]), ['\nFolder', 'https://example.test/docs\n短标题']);
  const whitespace = section('blank', 'Blank', [], { url: '/docs/blank/' });
  whitespace.page.section = 'docs';
  whitespace.page.html = '<p> &nbsp; </p>';
  assert.equal(navigationHref(whitespace.page), undefined);
  const written = section('written', 'Written', [], { url: '/docs/written/' });
  written.page.section = 'docs';
  written.page.html = '<p>这一节介绍目录里的文档。</p>';
  assert.equal(navigationHref(written.page), '/docs/written/');
  assert.deepEqual(sidebarLinkKeys([written]), ['/docs/written/\nWritten']);
});

test('C-C++ sidebar hrefs match when rendering percent-encodes plus, spaces, and CJK segments', () => {
  const syscall = leaf('syscall', '系统调用', '/docs/C-C++/%E7%B3%BB%E7%BB%9F%E8%B0%83%E7%94%A8/');
  const overview = leaf('cpp-overview', 'Overview', '/docs/C-C++/00-overview/');
  const stdlib = leaf('stdlib', 'C 标准库', '/docs/C-C++/C-%E6%A0%87%E5%87%86%E5%BA%93/');
  const basics = leaf('basics', 'C 语言基础', '/docs/C-C++/C/');
  const cppBasics = leaf('cpp-basics', 'C++ 语言基础', '/docs/C-C++/cpp-basics/');
  const cppStdlib = leaf('cpp-stdlib', 'C++ 标准库', '/docs/C-C++/cpp-standard-library/');
  const spaced = leaf('spaced', '带空格', '/docs/C-C++/a b/');
  const rawCjk = leaf('raw-cjk', '语言', '/docs/C-C++/语言/');
  const root = section('cpp', 'C/C++', [overview, syscall, stdlib, basics, cppBasics, cppStdlib, spaced, rawCjk], { url: '/docs/C-C++/' });
  const html = `<!doctype html><nav aria-label="主导航"><ul><li><a href="/archives/">Archives</a></li></ul><hr>
    <ul>
      <li><a href="/docs/">Docs</a></li>
      <li><a role="button">C/C++</a><ul>
      <li><a href="/docs/C-C%2b%2b/00-overview/">Overview</a></li>
      <li><a href="/docs/C-C%2B%2B/%E7%B3%BB%E7%BB%9F%E8%B0%83%E7%94%A8/">系统调用</a></li>
      <li><a href="/docs/C-C%2B%2B/C-%E6%A0%87%E5%87%86%E5%BA%93/">C 标准库</a></li>
      <li><a href="/docs/C-C%2B%2B/C/">C 语言基础</a></li>
      <li><a href="/docs/C-C%2B%2B/cpp-basics/">C++ 语言基础</a></li>
      <li><a href="/docs/C-C%2B%2B/cpp-standard-library/">C++ 标准库</a></li>
      <li><a href="/docs/C-C%2B%2B/a%20b/">带空格</a></li>
      <li><a href="/docs/C-C%2B%2B/%E8%AF%AD%E8%A8%80/">语言</a></li>
    </ul></li></ul></nav>
    <main><a href="/docs/C-C++/other/">正文链接</a></main>`;
  const expected = sidebarLinkKeys(scopeDocsNavigation([root], syscall.page));
  assert.ok(expected.some(key => key.startsWith('/docs/C-C++/%E7%B3%BB%E7%BB%9F%E8%B0%83%E7%94%A8/\n')));
  assert.ok(expected.includes('\nC/C++'));
  assertDocsSidebarScope(html, expected, '/docs/C-C++/');
  const rawHtml = html
    .replaceAll('/docs/C-C%2b%2b/', '/docs/C-C++/')
    .replaceAll('/docs/C-C%2B%2B/', '/docs/C-C++/')
    .replace('/docs/C-C++/a%20b/', '/docs/C-C++/a b/')
    .replace('/docs/C-C++/%E8%AF%AD%E8%A8%80/', '/docs/C-C++/语言/');
  assertDocsSidebarScope(rawHtml, expected, '/docs/C-C++/');
  assert.throws(() => assertDocsSidebarScope(html.replace('>Overview<', '>其他<'), expected, '/docs/C-C++/'), /scope mismatch: \/docs\/C-C\+\+\//);
});

test('rendered docs sidebar ignores the site menu, footer, and article body', () => {
  const html = `<!doctype html><nav aria-label="主导航"><h2><a href="/">LYon's Blog</a></h2>
    <ul><li><a href="/archives/">Archives</a></li><li><a href="/docs/">Docs</a></li></ul><hr>
    <ul><li><a href="/docs/">Docs</a></li><li><a role="button">Cloudflare</a><ul>
      <li><a href="/docs/Cloudflare/00-overview/">文档导航</a></li>
      <li><a role="button">Workers 与开发工具</a><ul>
        <li><a href="/docs/Cloudflare/workers-runtime/">Workers 运行时</a></li>
        <li><a href="/docs/Cloudflare/cloudflare-workers-rate-limiting-api/"><img alt="">Rate Limiting API</a></li>
      </ul></li>
      <li><a role="button">Durable Objects</a><ul>
        <li><a href="/docs/Cloudflare/durable-objects/">Durable Objects 指南</a></li>
      </ul></li>
      <li><a role="button">Workflows</a><ul>
        <li><a href="/docs/Cloudflare/workflows/">Workflows 指南</a></li>
      </ul></li>
    </ul></li></ul></nav>
    <footer class="book-footer"><a href="/docs/AI/other/" rel="next">下一篇</a></footer>
    <main><a href="/docs/AI/article/">AI 文章</a></main>`;
  assert.throws(() => assertDocsSidebarScope(html, sidebarLinkKeys(scopeDocsNavigation(tree, rate.page)), rate.page.url), /below the divider/);
  const moved = html.replace('<li><a href="/archives/">Archives</a></li><li><a href="/docs/">Docs</a></li>', '<li><a href="/archives/">Archives</a></li>');
  assert.deepEqual(docsSidebarLinkKeys(moved), ['/docs/\nDocs', ...sidebarLinkKeys(scopeDocsNavigation(tree, rate.page))]);
  assertDocsSidebarScope(moved, sidebarLinkKeys(scopeDocsNavigation(tree, rate.page)), rate.page.url);
  const postHtml = `<nav aria-label="主导航"><ul><li><a href="/archives/">Archives</a></li></ul><hr><ul><li><a href="/docs/">Docs</a></li></ul></nav>`;
  assertDocsSidebarScope(postHtml, [], '/posts/hello/');
  assert.throws(() => docsSidebarLinkKeys('<nav></nav>', '/'), /Docs sidebar nav missing: \//);
});

test('BookLayout puts Docs below the divider and keeps previous/next on the full docs order', () => {
  const layout = readFileSync(new URL('../src/layouts/BookLayout.astro', import.meta.url), 'utf8');
  assert.match(layout, /const docs = flattenNavigation\(navigation\);/);
  assert.match(layout, /const previous = index >= 0 \? pageLink\(docs\[index - 1\]\) : undefined;/);
  assert.match(layout, /const next = index >= 0 \? pageLink\(docs\[index \+ 1\]\) : undefined;/);
  assert.match(layout, /navigation=\{\[docsLink, \.\.\.toNavigation\(docsTreeForPage\(page\)\)\]\}/);
  assert.doesNotMatch(layout, /flattenNavigation\(docsTreeForPage/);
  assert.doesNotMatch(layout, /DocsRelatedNav/);
});
