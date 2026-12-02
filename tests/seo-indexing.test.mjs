import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  NOINDEX_FOLLOW,
  NOINDEX_NOFOLLOW,
  TAG_HUB_MIN_PAGES,
  aggregationHeaderRules,
  aggregationRobots,
  headerRobotsValue,
  includeInSitemap,
  indexingConflict,
  collapsedListingAliases,
  listingRoot,
  pageNumberFromPath,
  pageRobots,
  renderAssetHeaders,
  robotsContent,
  tagPageCount,
} from '../src/lib/seo-indexing.mjs';
import { assertHeaderIndexing, assertPageIndexing } from '../scripts/verify-deployment.mjs';

const ids = count => Array.from({ length: count }, (_, index) => `page-${index}`);
const tags = [
  { name: 'Dense', url: '/tags/dense/', pageIds: ids(TAG_HUB_MIN_PAGES) },
  { name: 'Thin', url: '/tags/thin/', pageIds: ids(TAG_HUB_MIN_PAGES - 1) },
  { name: '健康', url: '/tags/%E5%81%A5%E5%BA%B7/', pageIds: ['a', 'b'] },
];

const indexable = [
  '/',
  '/posts/',
  '/posts/hello/',
  '/docs/',
  '/docs/guide/',
  '/weekly/',
  '/weekly/12/',
  '/links/',
  '/portfolio/',
  '/about/',
  '/timeline/',
  '/labs/',
  '/labs/agent-replay/',
  '/demos/2026/orbit/',
  '/ghstar/',
  '/tags/dense/',
];
const sitemapExcluded = [
  '/page/2/',
  '/posts/page/2/',
  '/weekly/page/2/',
  '/tags/',
  '/tags/dense/page/2/',
  '/tags/thin/',
  '/tags/thin/page/2/',
  '/tags/%E5%81%A5%E5%BA%B7/',
  '/archives/',
  '/archives/page/2/',
  '/archives/2026/',
  '/archives/2026/page/2/',
  '/categories/',
  '/categories/2026/',
  '/categories/2026/page/2/',
  '/email/unsubscribe/',
];

function html(robots) {
  const meta = robots ? `<meta name="robots" content="${robots}">` : '';
  return `<!doctype html><html><head>${meta}</head><body></body></html>`;
}
function context(url, extra = {}) {
  return { url, pageType: extra.type, tags, notFound: extra.notFound, pageCount: extra.pageCount };
}
function rendered(environment, url, extra = {}) {
  const robots = pageRobots({ environment, page: { url, type: extra.type }, tags, notFound: extra.notFound, pageCount: extra.pageCount });
  const headers = renderAssetHeaders({ production: environment === 'production', tags });
  return { robots, headers, header: headerRobotsValue(headers, url) };
}

test('tag hubs need at least 20 pages and the catalog count wins over an explicit override', () => {
  assert.equal(TAG_HUB_MIN_PAGES, 20);
  assert.equal(tagPageCount('/tags/dense/', tags, 1), 20);
  assert.equal(tagPageCount('/tags/thin/', tags, 40), 19);
  assert.equal(aggregationRobots('/tags/dense/', { tags }), null);
  assert.equal(aggregationRobots('/tags/thin/', { tags, pageCount: 40 }), NOINDEX_FOLLOW);
  assert.equal(aggregationRobots('/tags/other/', { pageCount: 20 }), null);
  assert.equal(aggregationRobots('/tags/other/', { pageCount: 19 }), NOINDEX_FOLLOW);
  assert.equal(aggregationRobots('/tags/missing/'), NOINDEX_FOLLOW);
  assert.equal(includeInSitemap('/tags/dense/', { tags }), true);
  assert.equal(includeInSitemap('/tags/thin/', { tags }), false);
  assert.equal(includeInSitemap('/tags/missing/'), false);
});

test('removed archive and year pagination redirects to the single listing page', () => {
  const canonical = ['/', '/page/2/', '/archives/', '/archives/2026/', '/categories/2026/', '/posts/', '/posts/page/2/', '/weekly/page/2/'];
  const paths = ['/archives/page/2/', '/archives/2026/page/3/', '/categories/2026/page/2/', '/posts/page/2/', '/weekly/page/2/', '/page/2/', '/archives/1999/page/2/'];
  assert.deepEqual(collapsedListingAliases(paths, canonical), [
    ['/archives/page/2/', '/archives/'],
    ['/archives/2026/page/3/', '/archives/2026/'],
    ['/categories/2026/page/2/', '/categories/2026/'],
  ]);
});

test('sitemap keeps canonical pages and drops thin tags, archives, categories, and later pagination', () => {
  const urls = [...indexable, ...sitemapExcluded];
  assert.deepEqual(urls.filter(url => includeInSitemap(url, { tags })), indexable);
  assert.deepEqual(sitemapExcluded.filter(url => includeInSitemap(url, { tags })), []);
  assert.equal(includeInSitemap('/llms.txt', { tags }), false);
  assert.equal(includeInSitemap('/llms-full.txt', { tags }), false);
  assert.equal(includeInSitemap('/llms.txt/', { tags }), false);
  assert.equal(includeInSitemap('/docs/guide.md', { tags }), false);
  assert.equal(includeInSitemap('/docs/guide/index.md', { tags }), false);
  assert.equal(includeInSitemap('/posts/hello/', { tags }), true);
  assert.equal(listingRoot('/posts/page/2/'), '/posts/');
  assert.equal(listingRoot('/page/2/'), '/');
  assert.equal(listingRoot('/archives/2026/page/2/'), '/archives/2026/');
  assert.equal(listingRoot('/tags/dense/page/2/'), '/tags/dense/');
  assert.equal(pageNumberFromPath('/weekly/page/2/'), 2);
  assert.equal(pageNumberFromPath('/docs/guide/'), 1);
});

test('production robots noindex only aggregation pages, while pagination of indexable listings stays indexable', () => {
  const production = url => robotsContent({ environment: 'production', url, tags });
  assert.equal(production('/tags/dense/'), undefined);
  assert.equal(production('/tags/dense/page/2/'), undefined);
  assert.equal(production('/tags/thin/'), NOINDEX_FOLLOW);
  assert.equal(production('/tags/thin/page/2/'), NOINDEX_FOLLOW);
  assert.equal(production('/tags/'), NOINDEX_FOLLOW);
  assert.equal(production('/tags/%E5%81%A5%E5%BA%B7/'), NOINDEX_FOLLOW);
  for (const url of ['/archives/', '/archives/2026/', '/archives/page/2/', '/archives/2026/page/2/', '/categories/', '/categories/2026/', '/categories/2026/page/2/']) {
    assert.equal(production(url), NOINDEX_FOLLOW, url);
  }
  for (const url of ['/', '/page/2/', '/posts/', '/posts/page/2/', '/posts/hello/', '/docs/guide/', '/weekly/', '/weekly/page/2/', '/weekly/12/', '/links/', '/portfolio/', '/about/', '/timeline/', '/labs/', '/labs/agent-replay/', '/demos/2026/orbit/']) {
    assert.equal(production(url), undefined, url);
    assert.equal(includeInSitemap(url, { tags }), !/\/page\/\d+\/$/.test(url), url);
  }
  assert.equal(robotsContent({ environment: 'production', url: '/email/unsubscribe/', pageType: 'reader' }), NOINDEX_NOFOLLOW);
  assert.equal(robotsContent({ environment: 'production', notFound: true, url: '/404.html' }), 'noindex');
});

test('preview keeps noindex, nofollow on every page, including pagination and canonical articles', () => {
  for (const url of [...indexable, ...sitemapExcluded]) {
    assert.equal(robotsContent({ environment: 'preview', url, tags, pageType: url === '/email/unsubscribe/' ? 'reader' : undefined }), NOINDEX_NOFOLLOW, url);
  }
  assert.equal(robotsContent({ environment: 'preview', notFound: true, url: '/404.html' }), NOINDEX_NOFOLLOW);
  assert.equal(includeInSitemap('/posts/hello/', { tags }), true);
  assert.equal(includeInSitemap('/page/2/', { tags }), false);
});

test('production headers match HTML robots and do not noindex rich tags or content pagination', () => {
  const rules = aggregationHeaderRules(tags).map(([path]) => path);
  assert.ok(rules.includes('/archives/*'));
  assert.ok(rules.includes('/categories/*'));
  assert.ok(rules.includes('/tags/'));
  assert.ok(rules.includes('/tags/thin/*'));
  assert.ok(rules.includes('/tags/%E5%81%A5%E5%BA%B7/*'));
  assert.ok(!rules.some(path => path.startsWith('/tags/dense')));
  const production = renderAssetHeaders({ production: true, tags });
  const preview = renderAssetHeaders({ production: false, tags });
  assert.doesNotMatch(production.split('/_astro/')[0], /X-Robots-Tag/);
  assert.match(preview, /X-Robots-Tag: noindex, nofollow/);
  assert.doesNotMatch(preview, /noindex, follow/);
  assert.match(production, /\/_astro\/\*/);
  assert.match(production, /Access-Control-Allow-Origin: \*/);
  for (const environment of ['production', 'preview']) {
    for (const url of [...indexable, ...sitemapExcluded]) {
      const extra = url === '/email/unsubscribe/' ? { type: 'reader' } : {};
      const page = rendered(environment, url, extra);
      assert.equal(indexingConflict(page.robots, page.header), null, `${environment} ${url}`);
      assert.doesNotThrow(() => assertPageIndexing(html(page.robots), page.header, environment, url, context(url, extra)), `${environment} ${url}`);
    }
    const missing = rendered(environment, '/404.html', { notFound: true });
    assert.doesNotThrow(() => assertPageIndexing(html(missing.robots), missing.header, environment, '/404.html', context('/404.html', { notFound: true })));
  }
});

test('verification rejects production noindex on content pagination and nofollow on aggregation pages', () => {
  const archives = context('/archives/');
  const header = headerRobotsValue(renderAssetHeaders({ production: true, tags }), '/archives/');
  assert.equal(header, NOINDEX_FOLLOW);
  assert.throws(() => assertPageIndexing(html('noindex, nofollow'), header, 'production', '/archives/', archives), /HTML robots must be "noindex, follow"/);
  assert.throws(() => assertHeaderIndexing('noindex, nofollow', 'production', '/archives/', archives), /disagree on nofollow|X-Robots-Tag/);
  const pageTwo = context('/posts/page/2/');
  assert.throws(() => assertPageIndexing(html('noindex, follow'), '', 'production', '/posts/page/2/', pageTwo), /Production HTML blocks indexing/);
  assert.throws(() => assertPageIndexing(html(''), headerRobotsValue(renderAssetHeaders({ production: true, tags }), '/tags/thin/'), 'production', '/tags/thin/', context('/tags/thin/')), /HTML robots must be "noindex, follow"/);
  assert.throws(() => assertPageIndexing(html('noindex, follow'), 'noindex, nofollow', 'preview', '/page/2/', context('/page/2/')), /HTML robots must be "noindex, nofollow"/);
  assert.equal(indexingConflict('noindex, follow', 'noindex, nofollow'), 'HTML robots and X-Robots-Tag disagree on nofollow');
  assert.equal(indexingConflict(undefined, 'noindex'), 'HTML robots and X-Robots-Tag disagree on noindex');
  assert.equal(indexingConflict('noindex, follow', ''), null);
  assert.equal(indexingConflict(NOINDEX_NOFOLLOW, 'noindex, nofollow, noindex, follow'), 'X-Robots-Tag lists both follow and nofollow');
});

test('build scripts share the indexing helper', async () => {
  const [finalize, verifyBuild, verifyDeployment, layout, route] = await Promise.all([
    readFile(new URL('../scripts/finalize-build.mjs', import.meta.url), 'utf8'),
    readFile(new URL('../scripts/verify-build.mjs', import.meta.url), 'utf8'),
    readFile(new URL('../scripts/verify-deployment.mjs', import.meta.url), 'utf8'),
    readFile(new URL('../src/layouts/BookLayout.astro', import.meta.url), 'utf8'),
    readFile(new URL('../src/pages/[...path].astro', import.meta.url), 'utf8'),
  ]);
  assert.match(finalize, /includeInSitemap\(route\.url, \{ tags: content\.tags, omit: emptyDocsSectionShells \}\)/);
  assert.doesNotMatch(finalize, /route\.url !== '\/email\/unsubscribe\/'/);
  assert.match(verifyBuild, /renderAssetHeaders\(/);
  assert.match(verifyBuild, /includeInSitemap\(route\.url, \{ tags: content\.tags, omit: emptyDocsSectionShells \}\)/);
  assert.match(verifyDeployment, /assertPageIndexing/);
  assert.match(layout, /pageRobots\(/);
  assert.match(route, /pageRobots\(/);
});
