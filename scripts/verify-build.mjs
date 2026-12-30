import { access, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { parse, parseFragment } from 'parse5';
import { assetPathname, defaultSocialImage, publicURL } from '../src/lib/public-url.mjs';
import { buildDocsNavigation, scopeDocsNavigation } from '../src/lib/docs-navigation.mjs';
import { displayDate, hasAuthoredHtml, sidebarLinkKeys } from '../src/components/book/helpers.ts';
import { assertDocsSidebarScope } from './lib/docs-sidebar.mjs';
import { readDraftRoutes } from './draft-routes.mjs';
import { generateRouteRedirects } from './route-redirects.mjs';
import { publishedRouteHistory, routeLifecycle, migrationRoutes } from './route-lifecycle.mjs';
import { publicHtmlRoutes } from './canonical-links.mjs';
import { assertCanonical, assertCloudflareBundle, assertCloudflareHtml, assertCloudflareMarker, assertComments, assertSitemapLocations, canonicalLinks, caseVariantDirectoryConflicts, sitemapLocations, assertPageIndexing, assertRecentUpdates, assertRobotsPolicy, assertXMLSiteURLs, assetReferences, parseRedirects, removedAuthRoutes } from './verify-deployment.mjs';
import { docsSectionOverviewRedirects, emptyDocsSectionShellPaths, resolveDocsSectionRedirect } from '../src/lib/docs-section-shells.mjs';
import { aggregationRobots, collapsedListingAliases, headerRobotsValue, includeInSitemap, pageNumberFromPath, renderAssetHeaders } from '../src/lib/seo-indexing.mjs';
import { docsSectionRedirectPlan } from './docs-section-redirects.mjs';
import { context7AskPageIndexSentence, context7AskSearchParagraph } from '../src/lib/context7-ask.mjs';
import { isAgentPublicPage } from './lib/agent-markdown.mjs';
import { auditContentLinks } from './internal-links.mjs';
import { mapLimit } from './lib/map-limit.mjs';
import { assertPostsIndexHtml } from './lib/posts-index-html.mjs';
const root = fileURLToPath(new URL('../', import.meta.url)), output = path.join(root, 'dist');
const { values } = parseArgs({ options: { env: { type: 'string' }, help: { type: 'boolean' } } });
if (values.help) { console.log('Usage: node scripts/verify-build.mjs [--env production|preview]\nDefaults to PUBLIC_SITE_ENV, then preview.'); process.exit(0); }
const environment = values.env || process.env.PUBLIC_SITE_ENV || 'preview';
assert.ok(['production', 'preview'].includes(environment), 'Verification environment must be production or preview');
const cloudflare = process.env.BLOG_BACKEND === 'cloudflare';
const marker = JSON.parse(await readFile(path.join(output, 'blog-release.json'), 'utf8'));
assert.equal(marker.backend, cloudflare ? 'cloudflare' : undefined, 'The verified release uses a different backend');
if (cloudflare) {
  assertCloudflareMarker(marker, environment);
  const corpus = JSON.parse(await readFile(path.join(root, '.generated/ai-search/manifest.json'), 'utf8'));
  assert.deepEqual(marker, { version: 1, ...corpus.revision, corpusHash: corpus.corpusHash, environment: corpus.environment },
    'Public search corpus and release marker differ');
  await assertCloudflareBundle(path.join(output, '_astro'));
}
const content = JSON.parse(await readFile(path.join(root, '.generated/content.json'), 'utf8'));
const docsNavigation = buildDocsNavigation(content.pages);
assert.deepEqual(content.diagnostics.warnings.filter(warning => warning.startsWith('Unresolved relref')), [], 'Every prose relref must resolve before publishing');
const routes = JSON.parse(await readFile(path.join(root, '.generated/routes.json'), 'utf8'));
const searchRecentUpdates = JSON.parse(await readFile(path.join(output, 'search/recent.json'), 'utf8'));
assertRecentUpdates(searchRecentUpdates, routes);
assert.deepEqual(caseVariantDirectoryConflicts(routes.map(route => route.url)), [],
  'Route directories that differ only in case collapse on a case-insensitive build host');
const legacy = JSON.parse(await readFile(path.join(root, 'scripts/legacy-routes.json'), 'utf8'));
const htmlPath = url => path.join(output, decodeURIComponent(url), 'index.html');
const assets = new Set();
const headerText = await readFile(path.join(output, '_headers'), 'utf8');
assert.equal(headerText, renderAssetHeaders({ production: environment === 'production' }), 'Static _headers must match the SEO indexing policy');
const headerRobots = url => headerRobotsValue(headerText, url);
function indexingContext(url, route = routes.find(item => item.url === url)) {
  return { url, pageType: route?.type };
}
function checkPage(html, url, route) {
  assertCanonical(html, url);
  assertPageIndexing(html, headerRobots(url), environment, url, indexingContext(url, route));
  for (const asset of assetReferences(html, url)) assets.add(asset);
}
const attributes = node => Object.fromEntries((node.attrs || []).map(({ name, value }) => [name, value]));
function descendants(node) {
  return [node, ...(node.childNodes || []).flatMap(descendants)];
}
function textContent(node, proseOnly = false) {
  if (['script', 'style', 'template', ...(proseOnly ? ['pre', 'code'] : [])].includes(node.tagName)) return '';
  return node.nodeName === '#text' ? node.value : (node.childNodes || []).map(child => textContent(child, proseOnly)).join(' ');
}
const normalizeText = value => value.replace(/\s+/g, ' ').trim();
function assertMdxPage(html, page) {
  const nodes = descendants(parse(html));
  const bodies = nodes.filter(node => Object.hasOwn(attributes(node), 'data-blog-mdx'));
  assert.equal(bodies.length, 1, `Blog MDX must render exactly one article body: ${page.url}`);
  const body = bodies[0];
  assert.equal(body.tagName, 'article', `Blog MDX must retain the article container: ${page.url}`);
  assert.ok(Object.hasOwn(attributes(body), 'data-pagefind-body'), `Blog MDX must retain its search boundary: ${page.url}`);
  const bodyNodes = descendants(body);
  const actualText = normalizeText(textContent(body));
  assert.ok(actualText, `Blog MDX must have server-rendered content: ${page.url}`);
  assert.ok(page.html?.trim(), `Blog MDX must have searchable metadata prose: ${page.url}`);
  // Compare original prose segments, allowing components to add their own text.
  const metadata = descendants(parseFragment(page.html));
  const samples = metadata.filter(node => node.tagName === 'p').flatMap(node => descendants(node))
    .filter(node => node.nodeName === '#text').map(node => normalizeText(node.value)).filter(text => text.length >= 32).slice(0, 3);
  for (const sample of samples) assert.ok(actualText.includes(sample), `Blog MDX lost its static article prose: ${page.url}`);
  for (const heading of page.headings) {
    const matches = bodyNodes.filter(node => /^h[1-6]$/.test(node.tagName || '') && attributes(node).id === heading.slug);
    assert.equal(matches.length, 1, `Blog MDX heading must match metadata exactly once (${heading.slug}): ${page.url}`);
  }
  // Code examples may intentionally contain shortcodes or module declarations.
  const prose = textContent(body, true);
  assert.doesNotMatch(prose, /\{\{[<%]\s*relref\b/, `Blog MDX contains an unresolved prose relref: ${page.url}`);
  assert.doesNotMatch(prose, /\bimport\s+[^;\n]{1,160}\s+from\s+['"]@\/components\//, `Blog MDX exposed its module source as prose: ${page.url}`);
  if (page.params?.slug === 'lieflat-charts-best-practices') {
    const demos = bodyNodes.filter(node => attributes(node)['data-demo'] === 'lieflat-tick-rows');
    assert.equal(demos.length, 1, 'The Lieflat article must embed its Tick Rows example exactly once');
    assert.ok(bodyNodes.some(node => node.tagName === 'astro-island' && descendants(node).includes(demos[0])), 'Tick Rows must retain its hydrated island');
    assert.ok(!bodyNodes.some(node => node.tagName === 'iframe'), 'The Lieflat article must render its example inline');
    const chart = descendants(demos[0]);
    const rows = chart.filter(node => Object.hasOwn(attributes(node), 'data-chart-row'));
    assert.deepEqual(rows.map(node => Number(attributes(node)['data-value'])), [18, 12, 6, 4], 'Tick Rows must retain the four teaching-data counts before hydration');
    assert.equal(new Set(rows.map(node => attributes(node)['data-name']).filter(Boolean)).size, 4, 'Tick Rows must label all four categories');
    for (const row of rows) {
      assert.equal(descendants(row).filter(node => Object.hasOwn(attributes(node), 'data-tick')).length, Number(attributes(row)['data-value']), 'Each Tick Rows mark must encode exactly one completed task');
    }
    assert.equal(chart.filter(node => Object.hasOwn(attributes(node), 'data-tick')).length, 40, 'Tick Rows must render all 40 data marks on the server');
    for (const type of ['f2', 'l14', 'f12']) {
      assert.equal(bodyNodes.filter(node => attributes(node)['data-demo'] === `lieflat-${type}`).length, 1, `Lieflat ${type} must appear exactly once`);
      assert.equal(bodyNodes.filter(node => attributes(node).id === `lieflat-${type}`).length, 1, `Lieflat ${type} must have a stable catalog anchor`);
    }
    assert.equal(bodyNodes.filter(node => Object.hasOwn(attributes(node), 'data-daily-point')).length, 14, 'F2 must preserve all 14 daily readings');
    assert.equal(bodyNodes.filter(node => Object.hasOwn(attributes(node), 'data-unit-dot')).length, 100, 'L14 must represent exactly 100 percentage points');
    assert.equal(bodyNodes.filter(node => Object.hasOwn(attributes(node), 'data-difference-bead')).length, 21, 'F12 default differences must total 21 minutes');
  }
}
const urls = new Set(routes.map(route => route.url));
const legacyURLs = new Set(legacy.pages.map(page => page.url));
// Migrated URLs still need a rendered canonical destination; actual redirects are checked below.
const counts = { routes: routes.length, originalRoutes: legacyURLs.size, comments: 0, math: 0, mermaid: 0, code: 0, blogMdx: 0 };
const pages = new Map(content.pages.map(page => [page.id, page]));
for (const route of routes) {
  const html = await readFile(htmlPath(route.url), 'utf8');
  checkPage(html, route.url, route);
  // Expected routes may keep a raw `+`; rendered hrefs use the public `%2B` spelling. The assertion normalizes both.
  assertDocsSidebarScope(html, sidebarLinkKeys(scopeDocsNavigation(docsNavigation, pages.get(route.id) ?? route)), route.url);
  if (route.url === '/archives/' || /^\/archives\/\d{4}\/$/.test(route.url) || /^\/categories\/\d{4}\/$/.test(route.url)) {
    assert.doesNotMatch(html, /\/page\/\d+\//, `Listing pagination must not render: ${route.url}`);
  }
  if (/^\/archives\/\d{4}\/$/.test(route.url)) {
    assert.doesNotMatch(html, /data-archive-limit-note/, `Year archive must list every article without the index cap note: ${route.url}`);
    assert.doesNotMatch(html, /查看\s*\d{4}\s*年全部\s*→/, `Year archive must not use the retired year-all footer: ${route.url}`);
  }
  const page = pages.get(route.id);
  if (page?.section === 'docs' && page.kind === 'section' && !page.hidden && !hasAuthoredHtml(page.html)) {
    assert.doesNotMatch(html, /data-docs-folder-index/, `Docs folder without authored prose must not render a generated index: ${route.url}`);
  }
  if (environment === 'production') {
    assert.ok(html.includes('https://www.googletagmanager.com/gtag/js?id=G-Q20952BPE6'), `Production analytics missing: ${route.url}`);
    const pvuv = html.match(/<script\b[^>]*\bsrc="https:\/\/www\.pvuv\.ai\/f\.js"[^>]*>/gi) ?? [];
    assert.equal(pvuv.length, 1, `Expected one PVUV script: ${route.url}`);
    assert.match(pvuv[0], /\sdefer\b/);
    assert.ok(pvuv[0].includes('data-site="GNSSDpVW"') && pvuv[0].includes('data-api="https://in.pvuv.ai"'), `Incorrect PVUV configuration: ${route.url}`);
    assert.ok(html.includes('https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=ca-pub-1305150098246428'), `Production AdSense missing: ${route.url}`);
  }
  const expectedComments = route.kind === 'page' && ['docs', 'posts', 'about', 'weekly', 'links'].includes(route.type);
  assertComments(html, expectedComments, route.url);
  if (expectedComments) counts.comments++;
  if (page?.mdx) { assertMdxPage(html, page); counts.blogMdx++; }
  const navigationTitle = page?.params?.linkTitle || page?.params?.linktitle || page?.params?.bookTitle || page?.params?.booktitle;
  if (route.kind === 'page' && ['docs', 'posts', 'weekly', 'links'].includes(route.type) && navigationTitle && navigationTitle !== page.title) {
    const article = descendants(parse(html)).find(node => node.tagName === 'article' && Object.hasOwn(attributes(node), 'data-pagefind-body'));
    const heading = article?.childNodes.find(node => node.tagName === 'h1');
    assert.ok(heading, `Article is missing its H1: ${route.url}`);
    assert.equal(normalizeText(textContent(heading)), normalizeText(page.title), `Article H1 must use the full title: ${route.url}`);
  }
  for (const [feature, pattern] of [['math', 'class="katex"'], ['mermaid', 'class="mermaid"'], ['code', 'data-blog-code-language=']]) {
    if (page?.html?.includes(pattern)) { assert.ok(html.includes(pattern), `${feature} lost in ${route.url}`); counts[feature]++; }
  }
}
for (const page of content.pages) {
  if (page.section !== 'docs' || !page.params?.synthetic) continue;
  const directory = String(page.id || '').startsWith('@section:')
    ? String(page.id).slice('@section:'.length)
    : String(page.source || '').replace(/\/_index\.mdx?$/i, '');
  assert.ok(!directory.includes('/'), `Docs folder without a hand-written _index.md must not become an overview page: ${directory || page.id}`);
}
assert.equal(counts.blogMdx, content.pages.filter(page => page.mdx).length, 'Every public Blog MDX page must have a verified final route');
assert.ok(counts.code > 0, 'Article code blocks must retain static source for the blog Pro renderer');
assert.ok(counts.math > 0 && counts.mermaid > 0, 'Math and Mermaid must survive the build');
for (const url of ['/', '/archives/', '/posts/', '/weekly/', '/timeline/', '/portfolio/', '/links/', '/tags/', '/categories/', '/about/', '/docs/']) assert.ok(urls.has(url), `Core route missing: ${url}`);
assert.ok(!urls.has('/modified/'), 'LastModified must not remain a canonical route');
{
  const home = await readFile(htmlPath('/'), 'utf8');
  assert.match(home, /href="\/favicon.ico"/, 'Browsers request /favicon.ico; the page must name that file');
  assert.match(home, /href="\/apple-touch-icon.png"/, 'iOS requests /apple-touch-icon.png; the page must name that file');
}
const archives = await readFile(htmlPath('/archives/'), 'utf8');
// Tabs renders the current item as a span. On /archives/ that item is All,
// so an anchor with href="/archives/" is not in this page.
assert.match(archives, /<span class="text-\[darkgrey\]" aria-current="page">All<\/span>/, 'Archives keeps the All tab');
assert.doesNotMatch(archives, /href="\/archives\/recent\/"/, 'Archives must not link to a separate recent page');
const archivePosts = descendants(parse(archives)).find(node => attributes(node).class?.split(/\s+/).includes('posts'));
const archiveRows = (archivePosts?.childNodes || []).filter(node => attributes(node).class?.split(/\s+/).includes('post'));
assert.ok(archiveRows.length > 0 && archiveRows.length <= 200, 'Archive index shows at most the latest 200 articles');
assert.doesNotMatch(archives, /href="\/archives\/page\//, 'Archive index must not paginate');
assert.doesNotMatch(archives, /查看\s*\d{4}\s*年全部/, 'Archive index must not offer a year-all footer link');
{
  const datedArchiveTotal = content.pages.filter(page => page.kind === 'page' && ['docs', 'posts', 'weekly'].includes(page.type) && page.date).length;
  if (datedArchiveTotal > 200) {
    assert.match(archives, /data-archive-limit-note[^>]*>\s*仅展示最新 200 篇\s*</, 'Archive index notes that only the latest 200 articles are shown');
    assert.equal(archiveRows.length, 200, 'A capped archive index shows exactly 200 articles');
  } else {
    assert.doesNotMatch(archives, /data-archive-limit-note/, 'Archive index hides the cap note when every dated article fits');
  }
}
const archiveDates = archiveRows.map(row => Date.parse(attributes(descendants(row).find(node => node.tagName === 'time')).datetime));
assert.equal(new Set(archiveRows.map(row => attributes(descendants(row).find(node => node.tagName === 'a')).href)).size, archiveRows.length, 'Archive index must not repeat articles');
assert.ok(archiveDates.every((value, index) => Number.isFinite(value) && (!index || value <= archiveDates[index - 1])), 'Archive index is newest publication first');
const archiveTocPattern = /<nav\b[^>]*\bdata-blog-archive-toc(?=[\s=>])[^>]*>([\s\S]*?)<\/nav>/g;
const archiveTOCs = [...archives.matchAll(archiveTocPattern)];
assert.ok(archiveTOCs.length > 0, 'Archives must render its year navigation');
const yearPageRoutes = routes.filter(route => /^\/archives\/\d{4}\/$/.test(route.url));
for (const [, navigation] of archiveTOCs) {
  assert.match(navigation, /data-blog-archive-year-list/, 'Archive TOCs render the year list');
  const links = [...navigation.matchAll(/<a\b[^>]*\bhref="([^"]+)"/g)].map((match) => match[1]);
  const yearLinks = links.filter(href => /^\/archives\/\d{4}\/$/.test(href));
  assert.deepEqual(yearLinks, yearPageRoutes.map(route => route.url), 'Archive years link to their own pages');
  assert.ok(yearLinks.every(href => !href.startsWith('#')), 'Archive years are not in-page anchors');
  assert.ok(!links.some(href => /^#\d{4}$/.test(href)), 'Archive year navigation must not keep hash anchors');
  assert.ok(navigation.includes(`，跨 <a href="/categories/" aria-label="按年份浏览">${yearLinks.length}</a> 年</p>`), 'Archive statistics count the linked years');
}
assert.equal(routes.some(route => /^\/archives\/page\/\d+\/$/.test(route.url) || /^\/archives\/\d{4}\/page\/\d+\/$/.test(route.url) || /^\/categories\/\d{4}\/page\/\d+\/$/.test(route.url)), false, 'Archive and year listings must not generate pagination URLs');
const archiveIndex = routes.find(route => route.url === '/archives/');
assert.ok(archiveIndex && archiveIndex.entryIds.length > 0 && archiveIndex.entryIds.length <= 200, 'Archive index keeps the latest 200 articles on one page');
const yearCounts = new Map();
for (const page of content.pages) {
  if (page.kind !== 'page' || !['docs', 'posts', 'weekly'].includes(page.type)) continue;
  const year = displayDate(page).slice(0, 4);
  if (!/^\d{4}$/.test(year)) continue;
  yearCounts.set(year, (yearCounts.get(year) || 0) + 1);
}
for (const [year, count] of yearCounts) {
  const route = routes.find(item => item.url === `/archives/${year}/`);
  assert.ok(route, `Year archive missing: ${year}`);
  assert.equal(route.entryIds.length, count, `Year archive must list every article: ${year}`);
}
for (const term of content.categories) {
  if (!/^\/categories\/\d{4}\/$/.test(term.url)) continue;
  const route = routes.find(item => item.url === term.url);
  assert.ok(route, `Year category missing: ${term.url}`);
  assert.equal(route.entryIds.length, term.pageIds.length, `Year category must list every article: ${term.url}`);
}
assert.ok(yearPageRoutes.length > 0, 'Each publication year needs an archive page');
const sampleYear = yearPageRoutes[0];
const yearPage = await readFile(htmlPath(sampleYear.url), 'utf8');
const yearTOCs = [...yearPage.matchAll(archiveTocPattern)];
assert.ok(yearTOCs.length > 0, 'Year archives share the year navigation');
for (const [, navigation] of yearTOCs) {
  assert.match(navigation, /data-blog-archive-year-list/, 'Year archive TOCs render the year list');
  assert.match(navigation, new RegExp(`href="${sampleYear.url}"[^>]*aria-current="page"`), 'The TOC marks the open year');
}
for (const html of [archives, yearPage]) {
  assert.match(html, /data-archive-content/, 'Archive content keeps its safe inset wrapper');
  assert.doesNotMatch(html, /data-archive-year-jump/, 'Archive pages use only the TOC for year navigation');
}
const postsIndex = routes.find(route => route.url === '/posts/');
assert.equal(routes.some(route => /^\/posts\/page\/\d+\/$/.test(route.url)), false, 'Posts index must not paginate');
assertPostsIndexHtml(await readFile(htmlPath('/posts/'), 'utf8'), postsIndex?.entryIds.length ?? 0);
for (const url of ['/index.xml', '/posts/index.xml', '/weekly/index.xml', '/links/index.xml', '/sitemap.xml', '/robots.txt', '/404.html', '/favicon.ico', '/apple-touch-icon.png', '/icons/menu.svg', '/icons/chevron-right.svg', '/icons/favicon.ico', '/katex/katex.min.css', '/katex/katex.min.js', '/katex/fonts/KaTeX_Main-Regular.woff2', '/pagefind/pagefind.js', '/pagefind/pagefind-entry.json', '/pagefind/pagefind-worker.js', '/demos/2026/rounded-timeline/index.html', '/labs/index.html', '/labs/agent-replay/index.html']) await access(path.join(output, url));
assertRobotsPolicy(await readFile(path.join(output, 'robots.txt'), 'utf8'), environment);
const sitemap = await readFile(path.join(output, 'sitemap.xml'), 'utf8');
if (environment === 'production') {
  const inventory = await readFile(path.join(output, 'indexnow-pages.json'), 'utf8');
  if (cloudflare) assert.ok(Buffer.byteLength(inventory) <= 900_000, 'IndexNow inventory exceeds the checkpoint limit');
  const pages = JSON.parse(inventory);
  assert.deepEqual(pages.map(([pathname]) => publicURL(pathname)), sitemapLocations(sitemap));
  for (const row of pages) {
    assert.equal(row.length, 2);
    assert.match(row[1], /^[a-f0-9]{64}$/);
  }
} else await assert.rejects(access(path.join(output, 'indexnow-pages.json')), {code: 'ENOENT'});
assert.match(sitemap, /<urlset\b/); assertXMLSiteURLs(sitemap, 'sitemap.xml');
assert.equal(includeInSitemap('/llms.txt'), false);
assert.equal(includeInSitemap('/llms-full.txt'), false);
assert.equal(includeInSitemap('/docs/guide.md'), false);
assert.ok(!sitemap.includes('llms.txt') && !/\.md<\/loc>/.test(sitemap), 'Sitemap stays on HTML URLs');
for (const name of ['llms.txt', 'llms-full.txt', '404.md']) await access(path.join(output, name));
const llmsIndex = await readFile(path.join(output, 'llms.txt'), 'utf8');
assert.ok(llmsIndex.includes(`## Search\n\n${context7AskSearchParagraph(false)}`), 'llms.txt search section must use the shared endpoint');
assert.equal(llmsIndex.includes('Page index:'), false, 'llms.txt search section does not repeat the page-index sentence');
const llmsFull = await readFile(path.join(output, 'llms-full.txt'), 'utf8');
assert.ok(llmsFull.includes(`## Search\n\n${context7AskSearchParagraph(false)}`));
const markdownNotFound = await readFile(path.join(output, '404.md'), 'utf8');
assert.ok(markdownNotFound.startsWith(`## Search\n\n${context7AskPageIndexSentence()}`), 'Markdown 404 must lead with the page index');
for (const type of ['docs', 'posts']) {
  const sample = content.pages.find((page) => page.kind === 'page' && page.type === type && page.html?.trim() && isAgentPublicPage(page));
  assert.ok(sample, `Published ${type} sample missing`);
  const relative = decodeURIComponent(sample.url).replace(/^\/|\/$/g, '');
  const markdown = await readFile(path.join(output, `${relative}.md`), 'utf8');
  assert.equal(await readFile(path.join(output, relative, 'index.md'), 'utf8'), markdown, `${sample.url} folder Markdown must match /path.md`);
  assert.ok(markdown.startsWith(`## Search\n\n${context7AskPageIndexSentence()}`), `${sample.url} Markdown must lead with the page index`);
  assert.ok(markdown.indexOf('\n# ') > 0, `${sample.url} Markdown title follows the search section`);
  assert.ok(!sitemap.includes(`<loc>${publicURL(sample.url.replace(/\/$/, '.md'))}</loc>`), `${sample.url} Markdown stays out of the sitemap`);
}
if (environment === 'production') {
  const headers = await readFile(path.join(output, '_headers'), 'utf8');
  assert.match(headers, /\/\*\.md\n  Content-Type: text\/markdown; charset=utf-8\n  X-Robots-Tag: noindex, follow/);
}
const notFound = await readFile(path.join(output, '404.html'), 'utf8');
assert.match(notFound, /页面未找到/); assertComments(notFound, false, '/404.html');
// The 404 body answers every missing URL, so it must not claim an address or article.
assert.deepEqual(canonicalLinks(notFound), [], '404 page must not declare a canonical');
assert.ok(!notFound.includes('BlogPosting') && !notFound.includes('og:url'), '404 page must not carry article metadata');
assert.match(notFound, /<meta\b[^>]*name="robots"[^>]*content="noindex/, '404 page must be noindex');
for (const asset of assetReferences(notFound, '/404.html')) assets.add(asset);
await assert.rejects(access(path.join(output, 'demos/2026/cloudflare-product-map')), { code: 'ENOENT' }, 'Removed demo assets must not be republished');
{
  const url = '/demos/2026/rounded-timeline/';
  const html = await readFile(htmlPath(url), 'utf8');
  assert.ok(html.includes(`data-astro-demo="${url}"`), `Demo must come from its Astro route, not an old copied artifact: ${url}`);
  checkPage(html, url); assertComments(html, false, url);
  for (const title of ['确认范围', '完成设计', '实现功能', '验收验证']) assert.ok(html.includes(title), `Timeline card must be present before JavaScript: ${title}`);
}
const feeds = new Set(['/index.xml', '/posts/index.xml', '/weekly/index.xml', '/links/index.xml']);
{
  const url = '/demos/2026/threejs-basics/';
  const html = await readFile(htmlPath(url), 'utf8');
  checkPage(html, url); assertComments(html, false, url);
  assert.ok(html.includes(`data-astro-demo="${url}"`), 'Three.js demo must use its Astro route');
  assert.ok(html.includes('data-demo="threejs-basics"'), 'Three.js scene markup must survive the build');
  assert.ok(html.includes('<noscript>'), 'The 3D demo must explain how to continue without JavaScript');
  assert.ok(!html.includes('cdn.jsdelivr.net'), 'The 3D demo must use bundled local dependencies');
  assert.ok(sitemap.includes(`<loc>${publicURL(url)}</loc>`), 'Three.js demo is discoverable in sitemap');
}
for (const term of [...content.tags, ...content.categories]) { assert.ok(urls.has(term.url), `Taxonomy page missing: ${term.url}`); feeds.add(`${term.url}index.xml`); }
for (const url of feeds) {
  const xml = await readFile(path.join(output, decodeURIComponent(url)), 'utf8');
  assert.match(xml, /<rss\b[^>]*version="2\.0"/); assertXMLSiteURLs(xml, url);
}
const redirects = parseRedirects(await readFile(path.join(output, '_redirects'), 'utf8'));
const workerRules = JSON.parse(await readFile(path.join(output, 'route-redirects.json'), 'utf8'));
const baseline = JSON.parse(await readFile(path.join(root, '.generated/route-history-baseline.json'), 'utf8'));
if (environment === 'production') assert.equal(baseline.source, 'published', 'Production must compare against published route history');
const policy = JSON.parse(await readFile(path.join(root, 'scripts/route-migrations.json'), 'utf8'));
const allPublicRoutes = await publicHtmlRoutes(output);
const history = environment === 'production' ? await publishedRouteHistory() : baseline.history;
const shellRedirects = docsSectionRedirectPlan(content.pages);
const lifecycleRoutes = await migrationRoutes(allPublicRoutes, policy, output);
const lifecycle = routeLifecycle(lifecycleRoutes, [...content.pages.flatMap(page => page.aliases.map(alias => [alias, page.url])), ['/page/1/', '/'], ...collapsedListingAliases(history.paths, allPublicRoutes.map(route => route.url)), ...shellRedirects.aliases], policy, history, await readDraftRoutes());
assert.deepEqual(JSON.parse(await readFile(path.join(output, 'route-history.json'), 'utf8')), lifecycle.history, 'Route history must retain every previously published URL');
assert.deepEqual(JSON.parse(await readFile(path.join(output, 'route-retirements.json'), 'utf8')), lifecycle.retired, 'Retired HTTP statuses must match the reviewed policy');
const expectedRedirects = generateRouteRedirects(lifecycleRoutes, lifecycle.aliases, [...lifecycle.migrations, ...shellRedirects.workerExtras], lifecycle.retired);
assert.deepEqual(redirects, expectedRedirects.staticRules, 'Static aliases must match the current route table');
assert.deepEqual(workerRules, expectedRedirects.workerRules, 'Worker redirects must match the current route table');
const workerRedirects = Object.entries(workerRules).map(([from, to]) => ({ from, to, status: 301 }));
const publicRoutes = new Set(lifecycleRoutes.map(route => assetPathname(route.url)));
const missing = [...legacyURLs].filter(url => !publicRoutes.has(assetPathname(url)) && !Object.hasOwn(workerRules, assetPathname(url)) && !Object.hasOwn(lifecycle.retired, assetPathname(url)));
assert.deepEqual(missing, [], 'Every original public route must remain available or explicitly retired');
for (const { from, to } of workerRedirects) {
  assert.ok(!publicRoutes.has(from) && !publicRoutes.has(`${from}/`), `Worker redirect shadows a canonical route: ${from}`);
  assert.ok(publicRoutes.has(to), `Worker redirect has no destination: ${from}`);
  assert.ok(!Object.hasOwn(workerRules, to), `Worker redirect chains: ${from}`);
}
const buildSummary = JSON.parse(await readFile(path.join(root, '.generated/build-summary.json'), 'utf8'));
assert.equal(buildSummary.redirects, workerRedirects.length, 'Build summary must count all Worker sources');
assert.equal(buildSummary.staticRedirects, redirects.length, 'Build summary must count static aliases separately');
const locations = sitemapLocations(sitemap);
const emptyDocsSectionShells = emptyDocsSectionShellPaths(content.pages);
const expectedSitemap = allPublicRoutes
  .filter(route => includeInSitemap(route.url, { omit: emptyDocsSectionShells }))
  .map(route => publicURL(route.url));
assert.deepEqual(new Set(locations), new Set(expectedSitemap), 'Sitemap must list indexable canonical URLs and omit tags, archives, categories, later pagination pages, empty docs section shells, and the email settings page');
for (const loc of locations) {
  const url = new URL(loc).pathname;
  assert.equal(includeInSitemap(url, { omit: emptyDocsSectionShells }), true, `Sitemap includes a URL outside the indexing policy: ${url}`);
  assert.equal(pageNumberFromPath(url), 1, `Sitemap includes a paginated URL: ${url}`);
  assert.equal(aggregationRobots(url), null, `Sitemap includes an aggregation URL: ${url}`);
}
const email = await readFile(htmlPath('/email/unsubscribe/'), 'utf8');
assert.match(email, /<meta\b[^>]*name="robots"[^>]*content="noindex/, 'Email settings must stay noindex');
assert.match(email, /<meta\b[^>]*name="referrer"[^>]*content="no-referrer"/, 'Email links must not share a referrer');
assert.match(email, /<html\b[^>]*data-private-email/, 'Email settings must opt out of telemetry');
assert.doesNotMatch(email, /googletagmanager|googlesyndication|pvuv\.ai|data-blog-chat-widget|GoogleOneTapPrompt/i);
for (const script of descendants(parse(email)).filter(node => node.tagName === 'script')) {
  const src = attributes(script).src;
  if (src) assert.match(src, /^\/(?!\/)/, 'Only same-origin scripts are allowed on email settings');
}
await access(path.join(output, new URL(defaultSocialImage).pathname));
// Workers Builds 3ba1e083 died here: Promise.all opened every sitemap page at once
// and hit EMFILE at index 1003 (dist/posts/.../index.html, nofile around 1024).
// Every location is still read and checked; only the number of simultaneous opens is capped.
const sitemapReadConcurrency = 32;
const canonicals = new Map(await mapLimit(locations, sitemapReadConcurrency, async loc => {
  const url = new URL(loc).pathname;
  const html = await readFile(htmlPath(url), 'utf8');
  assertPageIndexing(html, headerRobots(url), environment, url, indexingContext(url));
  const nodes = descendants(parse(html));
  const headings = nodes.filter(node => node.tagName === 'h1');
  assert.equal(headings.length, 1, `Expected a single H1: ${url}`);
  assert.ok(normalizeText(textContent(headings[0])), `H1 must have text: ${url}`);
  const meta = new Map(nodes.filter(node => node.tagName === 'meta').map(node => {
    const { property, content } = attributes(node);
    return [property, content];
  }));
  for (const property of ['og:title', 'og:type', 'og:description', 'og:image', 'og:url']) {
    assert.ok(meta.get(property)?.trim(), `Missing ${property}: ${url}`);
  }
  assert.equal(meta.get('og:url'), loc, `Open Graph URL must match the canonical: ${url}`);
  assert.match(meta.get('og:image'), /^https?:\/\//, `Open Graph image must have a public URL: ${url}`);
  if (url === '/') assert.equal(meta.get('og:image'), defaultSocialImage, 'Home must have a branded share image');
  return [loc, canonicalLinks(html)];
}));
assertSitemapLocations(locations, { canonicalOf: loc => canonicals.get(loc), redirects: [...redirects, ...workerRedirects] });
const renderedPages = [];
for (const route of allPublicRoutes) renderedPages.push({ source: route.url, url: route.url, html: await readFile(htmlPath(route.url), 'utf8') });
if (cloudflare) {
  for (const page of renderedPages) assertCloudflareHtml(page.html, page.url);
  assertCloudflareHtml(notFound, '/404.html');
}
const links = await auditContentLinks({ pages: renderedPages, output, redirects: workerRedirects, canonicalRoutes: allPublicRoutes, site: 'https://yindongliang.com' });
assert.deepEqual(links.errors, [], 'Every rendered internal page link must use the canonical destination and a valid fragment');
assert.ok(redirects.some(rule => rule.from === '/page/1/' && rule.to === '/'), 'First-page redirect missing');
assert.ok(redirects.some(rule => rule.from === '/modified/' && rule.to === '/archives/' && rule.status === 301), 'Retired LastModified URL must redirect to archives');
assert.ok(!urls.has('/archives/recent/'), 'Recent archive must not remain a canonical route');
assert.ok(redirects.some(rule => rule.from === '/archives/recent/' && rule.to === '/archives/' && rule.status === 301), 'Retired recent archive URL must redirect to archives');
assert.ok(!sitemap.includes(`<loc>${publicURL('/modified/')}</loc>`), 'Retired LastModified URL must stay out of the sitemap');
const publishedPaths = new Set([...urls].map(url => assetPathname(url)));
for (const rule of redirects) {
  assert.ok(!publishedPaths.has(assetPathname(rule.from)), `Redirect shadows a canonical route: ${rule.from}`);
  assert.ok(publishedPaths.has(assetPathname(rule.to)), `Redirect has no destination: ${rule.from}`);
}
const shellAliasTargets = docsSectionOverviewRedirects(content.pages);
for (const page of content.pages) for (const alias of page.aliases) {
  if (!publishedPaths.has(assetPathname(alias))) {
    const to = resolveDocsSectionRedirect(page.url, shellAliasTargets);
    assert.ok(redirects.some(rule => assetPathname(rule.from) === assetPathname(alias) && assetPathname(rule.to) === assetPathname(to)), `Legacy alias redirect missing: ${alias}`);
  }
}
const searchEntry = JSON.parse(await readFile(path.join(output, 'pagefind/pagefind-entry.json'), 'utf8'));
assert.ok(Object.keys(searchEntry.languages || {}).length > 0, 'Search index must contain a language');
let indexedPages = 0;
for (const language of Object.values(searchEntry.languages)) {
  assert.ok(language.page_count > 0 && language.hash, 'Search index must contain pages'); indexedPages += language.page_count;
  await access(path.join(output, `pagefind/pagefind.${language.hash}.pf_meta`));
  await access(path.join(output, `pagefind/wasm.${language.wasm || 'unknown'}.pagefind`));
}
for (const directory of ['index', 'fragment']) assert.ok((await readdir(path.join(output, 'pagefind', directory))).length > 0, `Pagefind ${directory} files missing`);
// Unpublished account pages were removed; the shared circle is the only entry.
for (const url of ['/chat/', '/me/']) {
  await assert.rejects(access(htmlPath(url)), {code: 'ENOENT'}, `Removed account page must not be generated: ${url}`);
  assert.ok(!redirects.some(rule => rule.from === url), `Unpublished account URL does not need a redirect: ${url}`);
  assert.ok(!sitemap.includes(`<loc>${publicURL(url)}</loc>`), `Removed account URL is excluded from sitemap: ${url}`);
}
for (const url of removedAuthRoutes) {
  await assert.rejects(access(path.join(output, url)), {code: 'ENOENT'}, `Removed auth path must not be generated: ${url}`);
  await assert.rejects(access(path.join(output, `${url.slice(0, -1)}.html`)), {code: 'ENOENT'}, `Removed auth page must not be generated: ${url}`);
  assert.ok(!redirects.some(rule => rule.from === url || rule.from === url.slice(0, -1)), `Removed auth path must return 404 without redirects: ${url}`);
  assert.ok(!sitemap.includes(`<loc>${publicURL(url)}</loc>`), `Removed auth path must stay out of the sitemap: ${url}`);
}
const lab = await readFile(path.join(output, 'labs/index.html'), 'utf8');
checkPage(lab, '/labs/');
assert.match(lab, /href="\/demos\/2026\/lieflat-tick-rows\/"/, 'Labs must link to the standalone Lieflat demo');
assert.doesNotMatch(sitemap, /<loc>[^<]+\/ghstar\/<\/loc>/, 'The retired GitHub Star page must stay out of the sitemap');
await assert.rejects(access(htmlPath('/ghstar/')), { code: 'ENOENT' }, 'The retired GitHub Star page must not be generated');
const replay = await readFile(path.join(output, 'labs/agent-replay/index.html'), 'utf8');
checkPage(replay, '/labs/agent-replay/'); assertComments(replay, false, '/labs/agent-replay/');
assert.match(lab, /astro-island/); assert.match(lab, /AgentReplay/); assert.match(lab, /SvelteCounter/); assert.match(lab, /katex/);
assert.match(lab, /data-demo="heroui-pro-showcase"/, 'Labs must render the Pro component showcase');
assert.match(lab, /<h1[^>]*>Labs<\/h1>/, 'Labs title must match its navigation entry');
const labsTOC = lab.match(/<nav id="TableOfContents">([\s\S]*?)<\/nav>/)?.[1];
assert.ok(labsTOC, 'Labs must retain its section table of contents');
const labsAnchors = [...labsTOC.matchAll(/href="#([^"]+)"/g)];
assert.ok(labsAnchors.length > 0, 'Labs TOC must contain section links');
for (const [, anchor] of labsAnchors) {
  assert.ok(lab.includes(`id="${decodeURIComponent(anchor)}"`), `Labs TOC target missing: ${anchor}`);
}
for (const anchor of ['replay', 'try-it']) {
  assert.ok(replay.includes(`href="#${anchor}"`) && replay.includes(`id="${anchor}"`), `Replay TOC target missing: ${anchor}`);
}
assert.match(lab, /data-blog-code-language=/, 'Native MDX must use the same progressive code renderer');
assert.match(lab, /data-book-code-disabled/, 'The theme must not add a second ordinary code frame');
assertComments(lab, false, '/labs/');
for (const url of assets) {
  const target = path.resolve(output, `.${decodeURIComponent(url)}`);
  assert.ok(target.startsWith(output + path.sep), `Asset reference escapes dist: ${url}`);
  assert.ok((await stat(target)).isFile(), `Referenced asset missing: ${url}`);
}
const errors = [];
async function inspect(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isSymbolicLink() || /^(private|node_modules|\.git|\.obsidian|\.agents|\.claude|\.cursor|\.codex|\.github)$/i.test(entry.name)) errors.push(path.relative(output, path.join(directory, entry.name)));
    if (entry.isDirectory()) await inspect(path.join(directory, entry.name));
    else if (entry.isFile()) assert.ok((await stat(path.join(directory, entry.name))).size <= 25 * 1024 * 1024, `Asset exceeds static hosting limit: ${entry.name}`);
  }
}
await inspect(output); assert.deepEqual(errors, [], 'Only public generated artifacts can be deployed');
await writeFile(path.join(root, '.generated/verification.json'), JSON.stringify({ environment, ...counts, contentLinks: links.checkedLinks, feeds: feeds.size, redirects: workerRedirects.length, staticRedirects: redirects.length, assets: assets.size, indexedPages, checkedAt: new Date().toISOString() }, null, 2));
console.log(`Verified ${counts.routes} rendered routes; all ${counts.originalRoutes} original URLs retained; ${counts.comments} comment pages, ${counts.math} math pages, ${counts.mermaid} Mermaid pages, ${counts.code} code pages, ${counts.blogMdx} imported Blog MDX pages. ${links.checkedLinks} internal article links, ${feeds.size} feeds, ${workerRedirects.length} Worker redirects (${redirects.length} static aliases), ${assets.size} assets, search, existing demos, MDX/React/Svelte and ${environment} indexing policy passed.`);
