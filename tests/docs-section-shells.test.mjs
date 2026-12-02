import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { hasAuthoredHtml, navigationHref } from '../src/components/book/helpers.ts';
import {
  annotateDocsSectionOverviews,
  docsSectionOverviewRedirects,
  emptyDocsSectionShellPaths,
  isEmptyDocsSectionShell,
  resolveDocsSectionRedirect,
} from '../src/lib/docs-section-shells.mjs';
import { includeInSitemap } from '../src/lib/seo-indexing.mjs';
import { agentMarkdownDocuments, isAgentPublicPage } from '../scripts/lib/agent-markdown.mjs';
import { docsSectionRedirectPlan } from '../scripts/docs-section-redirects.mjs';
import { generateRouteRedirects } from '../scripts/route-redirects.mjs';
import { routeLifecycle } from '../scripts/route-lifecycle.mjs';
import { assetPathname } from '../src/lib/public-url.mjs';

const page = (overrides) => ({
  id: overrides.source || overrides.url,
  source: '',
  url: '/',
  title: 'Untitled',
  kind: 'page',
  section: 'docs',
  type: 'docs',
  html: '',
  hidden: false,
  collapse: true,
  redirect: false,
  aliases: [],
  params: {},
  ...overrides,
});

const apple = page({
  source: 'docs/Apple/_index.md',
  url: '/docs/Apple/',
  title: 'Apple',
  kind: 'section',
  html: '',
  aliases: ['/docs/Agents/'],
});
const appleOverview = page({
  source: 'docs/Apple/00-overview.md',
  url: '/docs/Apple/00-overview/',
  title: 'Overview',
  kind: 'page',
  html: '<p>Apple 平台文档导航。</p>',
  collapse: false,
});
const coreData = page({
  source: 'docs/Apple/CoreData/_index.md',
  url: '/docs/Apple/CoreData/',
  title: 'Core Data',
  kind: 'section',
  html: '<p> &nbsp; </p>',
});
const cli = page({
  source: 'docs/Agents/CLI/_index.md',
  url: '/docs/Agents/CLI/',
  title: 'CLI',
  kind: 'section',
  html: '   ',
});
const cliOverview = page({
  source: 'docs/Agents/CLI/00-overview.md',
  url: '/docs/Agents/CLI/cli-overview/',
  title: 'CLI Overview',
  kind: 'page',
  html: '<p>CLI 导航。</p>',
  collapse: false,
});
const ai = page({
  source: 'docs/AI/_index.md',
  url: '/docs/AI/',
  title: 'AI',
  kind: 'section',
  html: '<p>这一节介绍 AI 文档。</p>',
  collapse: true,
});
const aiOverview = page({
  source: 'docs/AI/00-overview.md',
  url: '/docs/AI/00-overview/',
  title: 'Overview',
  kind: 'page',
  html: '<p>AI 导航。</p>',
  collapse: false,
});
const git = page({
  source: 'docs/Git/_index.md',
  url: '/docs/Git/',
  title: 'Git',
  kind: 'section',
  html: '<p>Git 使用笔记。</p>',
  collapse: false,
});
const docsRoot = page({
  source: 'docs/_index.md',
  url: '/docs/',
  title: 'Docs',
  kind: 'section',
  html: '',
  collapse: false,
});
const docsRootOverview = page({
  source: 'docs/00-overview.md',
  url: '/docs/00-overview/',
  title: 'Overview',
  kind: 'page',
  html: '<p>总览。</p>',
  collapse: false,
});

const pages = [docsRoot, docsRootOverview, apple, appleOverview, coreData, cli, cliOverview, ai, aiOverview, git];
const shellPaths = emptyDocsSectionShellPaths(pages);
const plan = docsSectionRedirectPlan(pages);
const published = [docsRoot, docsRootOverview, appleOverview, coreData, cliOverview, ai, aiOverview, git];

function redirectTable() {
  const history = {
    version: 1,
    paths: pages.map((item) => item.url),
  };
  const aliases = [
    ...pages.flatMap((item) => item.aliases.map((alias) => [alias, item.url])),
    ...plan.aliases,
  ];
  const lifecycle = routeLifecycle(published, aliases, { version: 1, redirects: {}, retired: {} }, history);
  return generateRouteRedirects(published, lifecycle.aliases, [...lifecycle.migrations, ...plan.workerExtras], lifecycle.retired);
}

test('empty docs sections with a sibling overview 301 to that page and leave the sitemap', () => {
  assert.deepEqual(docsSectionOverviewRedirects(pages), [
    ['/docs/Apple/', '/docs/Apple/00-overview/'],
    ['/docs/Agents/CLI/', '/docs/Agents/CLI/cli-overview/'],
  ]);
  const { staticRules, workerRules } = redirectTable();
  for (const from of ['/docs/Apple/', '/docs/Agents/']) {
    assert.deepEqual(staticRules.find((rule) => rule.from === from), {
      from,
      to: '/docs/Apple/00-overview/',
      status: 301,
    });
  }
  assert.equal(workerRules['/docs/Apple/'], '/docs/Apple/00-overview/');
  assert.equal(workerRules['/docs/apple/'], '/docs/Apple/00-overview/');
  assert.equal(workerRules['/docs/Xcode/'], '/docs/Apple/00-overview/');
  assert.equal(workerRules['/docs/Agents/'], '/docs/Apple/00-overview/');
  assert.equal(workerRules['/docs/Agents/CLI/'], '/docs/Agents/CLI/cli-overview/');
  assert.equal(workerRules['/docs/Apple/00-overview/'], undefined);
  assert.equal(includeInSitemap('/docs/Apple/', { omit: shellPaths }), false);
  assert.equal(includeInSitemap('/docs/Agents/CLI/', { omit: shellPaths }), false);
  assert.equal(isAgentPublicPage(apple), false);
  assert.equal(isAgentPublicPage(cli), false);
  const documents = new Map(agentMarkdownDocuments(pages).map((document) => [document.path, document.body]));
  assert.equal(documents.has('/docs/Apple.md'), false);
  assert.equal(documents.has('/docs/Apple/index.md'), false);
  assert.equal(documents.has('/docs/Agents/CLI.md'), false);
  assert.equal(documents.get('/llms.txt').includes('](https://yindongliang.com/docs/Apple/)'), false);
  assert.equal(documents.get('/llms.txt').includes('](https://yindongliang.com/docs/Apple/00-overview/)'), true);
  const annotated = annotateDocsSectionOverviews(pages.map((item) => ({ ...item, params: { ...item.params }, aliases: [...item.aliases] })));
  const appleLink = annotated.find((item) => item.url === '/docs/Apple/');
  const cliLink = annotated.find((item) => item.url === '/docs/Agents/CLI/');
  assert.equal(navigationHref(appleLink), undefined);
  assert.equal(navigationHref({ ...appleLink, collapse: false }), '/docs/Apple/00-overview/');
  assert.equal(navigationHref({ ...cliLink, collapse: false }), '/docs/Agents/CLI/cli-overview/');
});

test('empty docs sections whose URLs need asset encoding redirect through route lifecycle', () => {
  const section = (slug, sourceSlug = slug) => page({
    source: `docs/${sourceSlug}/_index.md`,
    url: `/docs/${slug}/`,
    title: slug,
    kind: 'section',
    html: '',
  });
  const overview = (slug, sourceSlug = slug) => page({
    source: `docs/${sourceSlug}/00-overview.md`,
    url: `/docs/${slug}/00-overview/`,
    title: 'Overview',
    kind: 'page',
    html: '<p>导航。</p>',
    collapse: false,
  });
  const cpp = section('C-C++');
  cpp.aliases = ['/docs/cpp/'];
  const cppOverview = overview('C-C++');
  const colon = section('At:Sign');
  const colonOverview = overview('At:Sign');
  const at = section('User@Host');
  const atOverview = overview('User@Host');
  const spaced = section('A B');
  const spacedOverview = overview('A B');
  const specialPages = [cpp, cppOverview, colon, colonOverview, at, atOverview, spaced, spacedOverview];
  const specialPlan = docsSectionRedirectPlan(specialPages);
  assert.deepEqual(specialPlan.aliases, [
    ['/docs/C-C%2B%2B/', '/docs/C-C%2B%2B/00-overview/'],
    ['/docs/At%3ASign/', '/docs/At%3ASign/00-overview/'],
    ['/docs/User%40Host/', '/docs/User%40Host/00-overview/'],
    ['/docs/A%20B/', '/docs/A%20B/00-overview/'],
  ]);
  assert.deepEqual(specialPlan.workerExtras, [
    ['/docs/c-c%2B%2B/', '/docs/C-C%2B%2B/00-overview/'],
    ['/docs/at%3Asign/', '/docs/At%3ASign/00-overview/'],
    ['/docs/user%40host/', '/docs/User%40Host/00-overview/'],
    ['/docs/a%20b/', '/docs/A%20B/00-overview/'],
  ]);
  assert.equal(resolveDocsSectionRedirect('/docs/C-C++/', specialPlan.aliases), '/docs/C-C%2B%2B/00-overview/');
  assert.equal(resolveDocsSectionRedirect('/docs/At:Sign/00-overview/', specialPlan.aliases), '/docs/At:Sign/00-overview/');
  const encodedShells = emptyDocsSectionShellPaths(specialPages);
  assert.equal(includeInSitemap('/docs/C-C%2B%2B/', { omit: encodedShells }), false);
  assert.equal(includeInSitemap('/docs/At%3ASign/', { omit: encodedShells }), false);
  assert.equal(includeInSitemap('/docs/User%40Host/', { omit: encodedShells }), false);
  assert.equal(includeInSitemap('/docs/A%20B/', { omit: encodedShells }), false);
  assert.equal(includeInSitemap('/docs/C-C%2B%2B/00-overview/', { omit: encodedShells }), true);
  const published = [cppOverview, colonOverview, atOverview, spacedOverview];
  const lifecycle = routeLifecycle(published, [
    ...cpp.aliases.map((alias) => [alias, cpp.url]),
    ...specialPlan.aliases,
  ], { version: 1, redirects: {}, retired: {} }, {
    version: 1,
    paths: specialPages.map((item) => assetPathname(item.url)),
  });
  assert.deepEqual(lifecycle.aliases, [
    ['/docs/cpp/', '/docs/C-C%2B%2B/00-overview/'],
    ...specialPlan.aliases,
  ]);
  const { staticRules, workerRules } = generateRouteRedirects(published, lifecycle.aliases, [...lifecycle.migrations, ...specialPlan.workerExtras], lifecycle.retired);
  assert.deepEqual(staticRules.find((rule) => rule.from === '/docs/C-C%2B%2B/'), {
    from: '/docs/C-C%2B%2B/',
    to: '/docs/C-C%2B%2B/00-overview/',
    status: 301,
  });
  assert.equal(workerRules['/docs/c-c%2B%2B/'], '/docs/C-C%2B%2B/00-overview/');
  assert.equal(workerRules['/docs/at%3Asign/'], '/docs/At%3ASign/00-overview/');
  assert.equal(workerRules['/docs/user%40host/'], '/docs/User%40Host/00-overview/');
  assert.equal(workerRules['/docs/a%20b/'], '/docs/A%20B/00-overview/');
  assert.equal(staticRules.find((rule) => rule.from === '/docs/cpp/')?.to, '/docs/C-C%2B%2B/00-overview/');
});

test('empty docs sections without an overview stay unpublished in the sitemap and agent indexes', () => {
  assert.equal(isEmptyDocsSectionShell(coreData), true);
  assert.equal(docsSectionOverviewRedirects([coreData, appleOverview]).length, 0);
  assert.equal(includeInSitemap('/docs/Apple/CoreData/', { omit: shellPaths }), false);
  assert.equal(includeInSitemap('/docs/Apple/CoreData/'), true);
  assert.equal(isAgentPublicPage(coreData), false);
  const documents = agentMarkdownDocuments(pages);
  assert.equal(documents.some((document) => document.path === '/docs/Apple/CoreData.md'), false);
  assert.equal(navigationHref(coreData), undefined);
  assert.equal(navigationHref({ ...coreData, collapse: false, params: {} }), '/docs/Apple/CoreData/');
});

test('authored docs sections stay canonical pages, including when an overview file also exists', () => {
  assert.equal(isEmptyDocsSectionShell(ai), false);
  assert.equal(isEmptyDocsSectionShell(git), false);
  assert.equal(isEmptyDocsSectionShell(docsRoot), false);
  assert.deepEqual(plan.aliases.filter(([from]) => from === '/docs/AI/' || from === '/docs/Git/' || from === '/docs/'), []);
  const { staticRules, workerRules } = redirectTable();
  for (const url of ['/docs/AI/', '/docs/Git/', '/docs/']) {
    assert.equal(staticRules.some((rule) => rule.from === url), false);
    assert.equal(workerRules[url], undefined);
    assert.equal(includeInSitemap(url, { omit: shellPaths }), true);
  }
  assert.equal(isAgentPublicPage(ai), true);
  assert.equal(isAgentPublicPage(git), true);
  assert.equal(isAgentPublicPage(docsRoot), true);
  const listed = agentMarkdownDocuments(pages).find((document) => document.path === '/llms.txt').body;
  assert.match(listed, /\]\(https:\/\/yindongliang\.com\/docs\/AI\/\)/);
  assert.match(listed, /\]\(https:\/\/yindongliang\.com\/docs\/Git\/\)/);
  assert.match(listed, /\]\(https:\/\/yindongliang\.com\/docs\/\)/);
  assert.equal(navigationHref({ ...ai, params: { sectionOverview: '/docs/AI/00-overview/' } }), '/docs/AI/');
  assert.equal(navigationHref(git), '/docs/Git/');
});

test('buildViews does not publish an empty section that redirects to its overview', async () => {
  const fixture = {
    pages: [docsRoot, apple, appleOverview, coreData, ai, git].map((item) => ({ ...item })),
    tags: [],
    categories: [],
    diagnostics: { warnings: [], sourceCount: 6 },
  };
  const result = await build({
    entryPoints: [new URL('../src/lib/site.ts', import.meta.url).pathname],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    plugins: [{
      name: 'fixture-content',
      setup(plugin) {
        plugin.onResolve({ filter: /\.generated\/content\.json$/ }, () => ({ path: 'content', namespace: 'fixture' }));
        plugin.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: JSON.stringify(fixture), loader: 'json' }));
      },
    }],
  });
  const site = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`);
  const urls = site.buildViews().map((view) => view.page.url);
  assert.equal(urls.includes('/docs/Apple/'), false);
  assert.equal(urls.includes('/docs/Apple/00-overview/'), true);
  assert.equal(urls.includes('/docs/Apple/CoreData/'), true);
  assert.equal(urls.includes('/docs/AI/'), true);
  assert.equal(urls.includes('/docs/Git/'), true);
  assert.equal(urls.includes('/docs/'), true);
});

test('empty-shell detection matches the sidebar authored-html check', () => {
  for (const html of ['', '   ', '<p></p>', '<p> &nbsp; </p>', '<p>这一节介绍目录里的文档。</p>']) {
    const section = page({
      source: 'docs/Example/_index.md',
      url: '/docs/Example/',
      kind: 'section',
      html,
    });
    assert.equal(isEmptyDocsSectionShell(section), !hasAuthoredHtml(html), html);
  }
  assert.equal(isEmptyDocsSectionShell(page({ url: '/docs/', kind: 'section', source: 'docs/_index.md', html: '' })), false);
});

test('content preparation, sitemap finalization, and release verification share the shell policy', async () => {
  const [prepare, finalize, verify, site] = await Promise.all([
    readFile(new URL('../scripts/prepare-content.mjs', import.meta.url), 'utf8'),
    readFile(new URL('../scripts/finalize-build.mjs', import.meta.url), 'utf8'),
    readFile(new URL('../scripts/verify-build.mjs', import.meta.url), 'utf8'),
    readFile(new URL('../src/lib/site.ts', import.meta.url), 'utf8'),
  ]);
  assert.match(prepare, /annotateDocsSectionOverviews\(pages\)/);
  assert.match(site, /docsSectionOverviewTarget\(page, content\.pages\)/);
  assert.match(finalize, /docsSectionRedirectPlan\(content\.pages\)/);
  assert.match(finalize, /shellRedirects\.workerExtras/);
  assert.match(verify, /docsSectionRedirectPlan\(content\.pages\)/);
  assert.match(verify, /shellRedirects\.workerExtras/);
  assert.match(verify, /resolveDocsSectionRedirect\(page\.url, shellAliasTargets\)/);
});
