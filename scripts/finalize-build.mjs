import { mkdir, readFile, readdir, writeFile, access, rm } from 'node:fs/promises';
import path from 'node:path';
import { pageFingerprint } from './lib/indexnow-pages.mjs';
import { fileURLToPath } from 'node:url';
import { assertBuiltReaderConfig } from './reader-build.mjs';
import { previewBuildOutput } from './build-site.mjs';
import { publicURL } from '../src/lib/public-url.mjs';
import { emptyDocsSectionShellPaths } from '../src/lib/docs-section-shells.mjs';
import { collapsedListingAliases, includeInSitemap } from '../src/lib/seo-indexing.mjs';
import { docsSectionRedirectPlan } from './docs-section-redirects.mjs';
import { readDraftRoutes } from './draft-routes.mjs';
import { generateRouteRedirects } from './route-redirects.mjs';
import { routeBaseline, routeLifecycle, migrationRoutes } from './route-lifecycle.mjs';
import { canonicalizeOutputLinks, publicHtmlRoutes } from './canonical-links.mjs';
import { injectContext7Ask } from '../src/lib/context7-ask.mjs';
import { agentMarkdownDocuments } from './lib/agent-markdown.mjs';
const root = fileURLToPath(new URL('../', import.meta.url));
const output = await previewBuildOutput(root, process.env.BLOG_PREVIEW_OUTPUT_DIR, process.env.PUBLIC_SITE_ENV);
// Preserve Astro's snapshot of the configuration actually compiled into JS.
// Finalization can validate that snapshot, but must never recreate it from env.
await rm(path.join(root, '.generated/release.json'), { force: true });
await rm(path.join(root, '.generated/deployment.json'), { force: true });
if (process.env.PUBLIC_SITE_ENV === 'production') await assertBuiltReaderConfig(root);
else await rm(path.join(root, '.generated/reader-build.json'), { force: true });
const content = JSON.parse(await readFile(path.join(root, '.generated/content.json'), 'utf8'));
const routes = JSON.parse(await readFile(path.join(root, '.generated/routes.json'), 'utf8'));
const escape = value => String(value).replace(/[<>&"']/g, char => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[char]);
const absolute = publicURL;
const destination = url => {
  const relative = decodeURIComponent(url).replace(/^\//, '');
  const target = path.resolve(output, relative);
  if (target !== output && !target.startsWith(output + path.sep)) throw new Error('Output path escapes dist');
  return target;
};
async function put(url, text) { const target = destination(url); await mkdir(path.dirname(target), { recursive: true }); await writeFile(target, text); }
const validDate = value => value && Number.isFinite(Date.parse(value)) && Date.parse(value) > 0;
const regular = content.pages.filter(page => page.kind === 'page');
const pageById = new Map(content.pages.map(page => [page.id, page]));
const dateSort = (a, b) => (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0);
let feedCount = 0;
async function feed(route, entries) {
  const sorted = [...entries].sort(dateSort);
  const url = route.url + 'index.xml';
  const title = route.title || "LYon's Blog";
  const items = sorted.map(page => `<item><title>${escape(page.title)}</title><link>${escape(absolute(page.url))}</link><guid isPermaLink="true">${escape(absolute(page.url))}</guid>${validDate(page.date) ? `<pubDate>${new Date(page.date).toUTCString()}</pubDate>` : ''}<description>${escape(page.summary)}</description>${page.categories.map(category => `<category>${escape(category)}</category>`).join('')}</item>`).join('\n');
  await put(url, `<?xml version="1.0" encoding="utf-8"?>\n<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom"><channel><title>${escape(title)}</title><link>${escape(absolute(route.url))}</link><description>${escape(title)}</description><language>zh-CN</language><atom:link href="${escape(absolute(url))}" rel="self" type="application/rss+xml"/>${validDate(sorted[0]?.date) ? `<lastBuildDate>${new Date(sorted[0].date).toUTCString()}</lastBuildDate>` : ''}${items}</channel></rss>\n`);
  feedCount++;
}
await feed({url:'/',title:"LYon's Blog"}, regular);
for (const route of routes.filter(route => ['section', 'term', 'taxonomy'].includes(route.kind) && !/\/page\/\d+\/$/.test(route.url))) {
  const page = pageById.get(route.id);
  const entries = route.kind === 'section'
    ? regular.filter(entry => entry.section === page?.section && (page?.url === `/${page?.section}/` || entry.url.startsWith(route.url)))
    : route.entryIds.map(id => pageById.get(id)).filter(Boolean);
  await feed({ ...route, title: page?.title || route.id }, entries);
}
const publicRoutes = await publicHtmlRoutes(output);
const routeByURL = new Map(routes.map(route => [absolute(route.url), route]));
const emptyDocsSectionShells = emptyDocsSectionShellPaths(content.pages);
// Use the same canonical allowlist as the sitemap. Ignore build hashes, sidebar
// navigation and filesystem timestamps, which can change without an edit.
const indexNowPages = [];
const sitemap = [];
for (const route of publicRoutes) {
  if (!includeInSitemap(route.url, { omit: emptyDocsSectionShells })) continue;
  const url = absolute(route.url);
  const rendered = routeByURL.get(url);
  const page = pageById.get(rendered?.id);
  if (process.env.PUBLIC_SITE_ENV === 'production') {
    const entries = rendered?.entryIds?.map(id => pageById.get(id)?.url);
    const standalone = page ? '' : await readFile(destination(route.url + 'index.html'), 'utf8');
    indexNowPages.push([route.url, pageFingerprint(page, entries, standalone)]);
  }
  sitemap.push(`<url><loc>${escape(url)}</loc>${validDate(page?.lastmod) ? `<lastmod>${new Date(page.lastmod).toISOString()}</lastmod>` : ''}</url>`);
}
await put('/sitemap.xml', `<?xml version="1.0" encoding="utf-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${sitemap.join('\n')}</urlset>\n`);
if (process.env.PUBLIC_SITE_ENV === 'production') await put('/indexnow-pages.json', JSON.stringify(indexNowPages));
const agentDocuments = agentMarkdownDocuments(content.pages);
for (const document of agentDocuments) await put(document.path, document.body);
let aliasHtml = 0;
// macOS commonly uses a case-insensitive filesystem. Keep aliases that only differ
// in case in the host redirect manifest instead of overwriting a real HTML page.
const outputKeys = new Set(routes.map(route => decodeURIComponent(route.url).toLowerCase()));
const aliasEntries = content.pages.flatMap(page => page.aliases.map(alias => [alias, page.url]));
aliasEntries.push(['/page/1/', '/']);
const baseline = await routeBaseline(root, process.env.PUBLIC_SITE_ENV);
const policy = JSON.parse(await readFile(path.join(root, 'scripts/route-migrations.json'), 'utf8'));
aliasEntries.push(...collapsedListingAliases(baseline.history.paths, publicRoutes.map(route => route.url)));
const shellRedirects = docsSectionRedirectPlan(content.pages);
aliasEntries.push(...shellRedirects.aliases);
const lifecycleRoutes = await migrationRoutes(publicRoutes, policy, output);
const lifecycle = routeLifecycle(lifecycleRoutes, aliasEntries, policy, baseline.history, await readDraftRoutes());
const { staticRules, workerRules, preservedAliases, skippedCanonical } = generateRouteRedirects(lifecycleRoutes, lifecycle.aliases, [...lifecycle.migrations, ...shellRedirects.workerExtras], lifecycle.retired);
await writeFile(path.join(root, '.generated/route-history-baseline.json'), JSON.stringify(baseline) + '\n');
await put('/route-history.json', JSON.stringify(lifecycle.history, null, 2) + '\n');
await put('/route-retirements.json', JSON.stringify(lifecycle.retired, null, 2) + '\n');
for (const { from: alias, to: url } of staticRules) {
  const key = decodeURIComponent(alias).toLowerCase();
  if (outputKeys.has(key)) continue;
  outputKeys.add(key);
  const target = alias.endsWith('/') ? alias + 'index.html' : alias;
  const canonical = absolute(url);
  await put(target, `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="robots" content="noindex"><link rel="canonical" href="${escape(canonical)}"><meta http-equiv="refresh" content="0; url=${escape(url)}"><title>页面已迁移</title></head><body><a href="${escape(url)}">继续阅读</a></body></html>`);
  aliasHtml++;
}
await put('/_redirects', staticRules.map(({ from, to }) => `${from} ${to} 301`).join('\n') + '\n');
// Import from dist so the existing release seal covers exactly the JSON bytes
// bundled into the Worker. This contains only already-public route pathnames.
await put('/route-redirects.json', JSON.stringify(workerRules, null, 2) + '\n');
const redirects = Object.keys(workerRules).length;
const canonicalLinks = await canonicalizeOutputLinks(output, publicRoutes, workerRules);
await writeFile(path.join(root, '.generated/build-summary.json'), JSON.stringify({ routes: routes.length, feeds: feedCount, redirects, staticRedirects: staticRules.length, aliasHtml, canonicalLinks, preservedAliases, skippedCanonical, generatedAt: new Date().toISOString() }, null, 2));
const corpus = JSON.parse(await readFile(path.join(root, '.generated/ai-search/manifest.json'), 'utf8'));
await put('/blog-release.json', JSON.stringify({ version: 1, routeHistoryVersion: 1, ...corpus.revision, corpusHash: corpus.corpusHash, environment: corpus.environment }) + '\n');
if (process.env.PUBLIC_SITE_ENV === 'production') await assertBuiltReaderConfig(root);
await injectContext7AskPages(output);
console.log(`Finalized ${routes.length} content routes, ${feedCount} feeds, sitemap, ${agentDocuments.length} agent Markdown files and ${redirects} Worker redirects (${staticRules.length} static aliases; ${aliasHtml} alias HTML pages).`);

/** The theme owns `<body>`, so published HTML is normalized after every page and alias is written. */
async function injectContext7AskPages(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      await injectContext7AskPages(file);
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith('.html')) continue;
    const html = await readFile(file, 'utf8');
    const next = injectContext7Ask(html);
    if (next !== html) await writeFile(file, next);
  }
}
