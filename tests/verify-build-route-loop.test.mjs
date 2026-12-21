import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { hasAuthoredHtml } from '../src/components/book/helpers.ts';
import { docsSectionRoot } from '../src/lib/docs-navigation.mjs';

const source = readFileSync(new URL('../scripts/verify-build.mjs', import.meta.url), 'utf8');
const loopStart = source.indexOf('for (const route of routes)');
const loopEnd = source.indexOf('for (const page of content.pages)', loopStart);
const loopSource = source.slice(loopStart, loopEnd).trim();
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const injected = [
  'readFile', 'htmlPath', 'checkPage', 'assertDocsSidebarScope', 'sidebarLinkKeys',
  'scopeDocsNavigation', 'docsNavigation', 'assert', 'hasAuthoredHtml', 'assertComments',
  'assertMdxPage', 'descendants', 'parse', 'attributes', 'textContent', 'normalizeText',
  'docsSectionRoot',
];

function createRun(htmlFor) {
  const deps = {
    readFile: async (file) => {
      const html = htmlFor(file);
      if (typeof html !== 'string') throw new Error(`Missing rendered HTML for ${file}`);
      return html;
    },
    htmlPath: (url) => url,
    checkPage() {},
    assertDocsSidebarScope() {},
    sidebarLinkKeys: () => [],
    scopeDocsNavigation: () => [],
    docsNavigation: [],
    assert,
    hasAuthoredHtml,
    assertComments() {},
    assertMdxPage() { throw new Error('assertMdxPage should not run in this dry run'); },
    descendants() { throw new Error('descendants should not run in this dry run'); },
    parse() { throw new Error('parse should not run in this dry run'); },
    attributes() { throw new Error('attributes should not run in this dry run'); },
    textContent() { throw new Error('textContent should not run in this dry run'); },
    normalizeText() { throw new Error('normalizeText should not run in this dry run'); },
    docsSectionRoot,
  };
  const run = new AsyncFunction('routes', 'pages', 'content', 'environment', 'counts', ...injected, `'use strict';\n${loopSource}`);
  return async (routes, pageList, environment = 'preview') => {
    const counts = { comments: 0, math: 0, mermaid: 0, code: 0, blogMdx: 0 };
    const pages = new Map(pageList.map((page) => [page.id, page]));
    await run(routes, pages, { pages: pageList }, environment, counts, ...injected.map((name) => deps[name]));
    return counts;
  };
}

const section = (overrides = {}) => ({
  id: '@section:docs/AI',
  section: 'docs',
  kind: 'section',
  hidden: false,
  html: '',
  url: '/docs/AI/',
  source: 'docs/AI/_index.md',
  title: 'AI',
  params: {},
  ...overrides,
});
const child = (overrides = {}) => ({
  id: 'docs/AI/guide.md',
  hidden: false,
  parent: '/docs/AI/',
  url: '/docs/AI/guide/',
  ...overrides,
});
const routeFor = (page, overrides = {}) => ({
  id: page.id,
  url: page.url,
  kind: 'section',
  type: 'docs',
  ...overrides,
});

test('verify-build rejects generated docs indexes and synthetic nested folders', () => {
  assert.match(source, /Docs folder without authored prose must not render a generated index/);
  assert.match(source, /must not become an overview page/);
  assert.doesNotMatch(source, /Docs folder needs an overview route/);
  assert.doesNotMatch(source, /Empty docs folder must list its children/);
});

test('the route loop initializes page before the docs folder check', () => {
  assert.ok(loopSource.startsWith('for (const route of routes)'), 'the dry run must execute the route loop');
  assert.equal(loopSource.includes('for (const page of content.pages)'), false);
  const declaration = loopSource.indexOf('const page = pages.get(route.id)');
  const use = loopSource.indexOf('page?.section');
  assert.ok(declaration > 0 && use > declaration, 'page must be declared before the docs folder check');
});

test('an empty docs folder must not render a generated index and does not hit a temporal dead zone', async () => {
  const page = section();
  const pages = [page, child()];
  const run = createRun(() => '<article><h1>AI</h1></article>');
  const counts = await run([routeFor(page)], pages);
  assert.equal(counts.blogMdx, 0);
  const generated = '<nav data-docs-folder-index><a href="/docs/AI/guide/">Guide</a></nav>';
  const rejectGenerated = createRun(() => generated);
  await assert.rejects(rejectGenerated([routeFor(page)], pages), (error) => {
    assert.equal(error.name, 'AssertionError');
    assert.match(error.message, /Docs folder without authored prose must not render a generated index: \/docs\/AI\//);
    return true;
  });
  await assert.rejects(
    rejectGenerated([routeFor(section({ html: '<p> &nbsp; </p>' }))], [section({ html: '<p> &nbsp; </p>' }), child()]),
    /Docs folder without authored prose must not render a generated index: \/docs\/AI\//,
  );
});

test('the route loop accepts an empty docs folder without a generated child index', async () => {
  const page = section();
  const run = createRun(() => '<article><h1>AI</h1></article>');
  const byUrl = await run([routeFor(page)], [page, child()]);
  const byId = await run([routeFor(page)], [page, child({ parent: page.id })]);
  const bySource = await run([routeFor(page)], [page, child({ parent: page.source })]);
  assert.equal(byUrl.blogMdx, 0);
  assert.equal(byId.math, 0);
  assert.equal(bySource.code, 0);
});

test('authored, hidden, childless, and non-docs sections skip the folder index', async () => {
  const run = createRun(() => '<article><p>正文</p></article>');
  await run([routeFor(section({ html: '<p>这一节介绍目录里的文档。</p>' }))], [section({ html: '<p>这一节介绍目录里的文档。</p>' }), child()]);
  await run([routeFor(section({ html: '<p></p>' }))], [section({ html: '<p></p>' })]);
  await run([routeFor(section({ hidden: true }))], [section({ hidden: true }), child()]);
  await run([routeFor(section())], [section(), child({ hidden: true }), section()]);
  await run([routeFor(section({ section: 'posts', type: 'posts' }), { type: 'posts' })], [section({ section: 'posts' }), child()]);
});

test('a route with no content page, or a page without html, does not throw before later checks', async () => {
  const bare = { id: 'posts/note.md', section: 'posts', kind: 'page', title: 'Note', params: {}, url: '/posts/note/' };
  const run = createRun((url) => url === '/archives/2024/' ? '<div class="posts"></div>' : '<article>plain</article>');
  const counts = await run([
    { id: 'missing', url: '/tags/missing/', kind: 'term', type: 'tags' },
    routeFor(bare, { kind: 'page', type: 'posts' }),
    { id: 'year', url: '/archives/2024/', kind: 'page', type: 'archives-year' },
  ], [bare]);
  assert.equal(counts.math, 0);
  assert.equal(counts.comments, 1);
  const paginated = createRun(() => '<a href="/archives/2024/page/2/">2</a>');
  await assert.rejects(
    paginated([{ id: 'year', url: '/archives/2024/', kind: 'page', type: 'archives-year' }], []),
    /Listing pagination must not render: \/archives\/2024\//,
  );
  const year = { id: 'year', url: '/archives/2024/', kind: 'page', type: 'archives-year' };
  const capped = createRun(() => '<p data-archive-limit-note>仅展示最新 200 篇</p>');
  await assert.rejects(capped([year], []), /Year archive must list every article without the index cap note: \/archives\/2024\//);
  const retired = createRun(() => '<a href="/archives/2024/">查看 2024 年全部 →</a>');
  await assert.rejects(retired([year], []), /Year archive must not use the retired year-all footer: \/archives\/2024\//);
});

test('metadata feature markers are read from the initialized page', async () => {
  const page = section({ html: 'class="katex" class="mermaid"', kind: 'page', url: '/docs/AI/guide/' });
  const present = createRun(() => '<p class="katex"></p><pre class="mermaid"></pre>');
  const counts = await present([routeFor(page, { kind: 'page' })], [page]);
  assert.equal(counts.math, 1);
  assert.equal(counts.mermaid, 1);
  assert.equal(counts.code, 0);
  const missing = createRun(() => '<article></article>');
  await assert.rejects(missing([routeFor(page, { kind: 'page' })], [page]), /math lost in \/docs\/AI\/guide\//);
});

test('production checks run after page is initialized', async () => {
  const page = section({ html: '<p>这一节介绍目录里的文档。</p>' });
  const analytics = 'https://www.googletagmanager.com/gtag/js?id=G-Q20952BPE6 https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=ca-pub-1305150098246428';
  const pvuv = '<script defer src="https://www.pvuv.ai/f.js" data-site="GNSSDpVW" data-api="https://in.pvuv.ai"></script>';
  const ready = createRun(() => `<html>${analytics}${pvuv}</html>`);
  for (const scripts of ['', pvuv + pvuv, pvuv.replace('GNSSDpVW', 'wrong')]) {
    const invalid = createRun(() => `<html>${analytics}${scripts}</html>`);
    await assert.rejects(invalid([routeFor(page)], [page], 'production'), /PVUV/);
  }
  await ready([routeFor(page)], [page, child()], 'production');
  const missing = createRun(() => '<html></html>');
  await assert.rejects(missing([routeFor(page)], [page], 'production'), /Production analytics missing: \/docs\/AI\//);
});
