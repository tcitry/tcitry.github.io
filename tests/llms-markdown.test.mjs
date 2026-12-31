import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';
import { siteOrigin } from '../src/lib/public-url.mjs';
import { agentMarkdownDocuments, isAgentPublicPage, renderPageMarkdown } from '../scripts/lib/agent-markdown.mjs';
import {
  context7AskPageIndexSentence,
  context7AskSearchParagraph,
  context7AskSearchSection,
} from '../src/lib/context7-ask.mjs';
import {
  htmlPathFromMarkdown,
  markdownCanonicalURL,
  markdownNotFoundDocument,
  withAgentAsset,
  withMarkdownResponse,
} from '../src/lib/markdown-routes.mjs';
import { includeInSitemap, renderAssetHeaders } from '../src/lib/seo-indexing.mjs';
import { routeRedirectResponse, routeRetirementResponse } from '../worker/route-redirects.mjs';
import { withContext7AskLink } from '../src/lib/context7-ask.mjs';

const page = (overrides) => ({
  id: overrides.url,
  source: '',
  kind: 'page',
  section: '',
  type: 'page',
  description: '',
  summary: '',
  html: '',
  hidden: false,
  redirect: false,
  params: {},
  title: 'Untitled',
  ...overrides,
});

const pages = [
  page({ url: '/', kind: 'home', type: 'home', title: "LYon's Blog", summary: '站点简介' }),
  page({ url: '/docs/', kind: 'section', section: 'docs', type: 'docs', title: 'Docs', summary: '文档目录' }),
  page({ url: '/docs/guide/', section: 'docs', type: 'docs', title: 'Guide', summary: '指南摘要', html: '<p>Guide body</p>' }),
  page({ url: '/posts/', kind: 'section', section: 'posts', type: 'posts', title: 'Posts' }),
  page({ url: '/posts/hello/', section: 'posts', type: 'posts', title: 'Hello', summary: '文章摘要', html: '<h2>Part</h2><p>Post body</p>' }),
  page({ url: '/weekly/', kind: 'section', section: 'weekly', type: 'weekly', title: 'Weekly' }),
  page({ url: '/links/', kind: 'section', section: 'links', type: 'links', title: 'Links' }),
  page({ url: '/about/', type: 'about', title: 'About', summary: '关于' }),
  page({ url: '/posts/secret-draft/', section: 'posts', type: 'posts', title: 'Secret Draft', params: { draft: true }, html: '<p>draft body</p>' }),
  page({ url: '/docs/hidden-note/', section: 'docs', type: 'docs', title: 'Hidden Doc', hidden: true }),
  page({ url: '/posts/gone/', section: 'posts', type: 'posts', title: 'Redirected Post', redirect: true }),
  page({ url: '/private/note/', title: 'Private Note', html: '<p>private body</p>' }),
  page({ url: '/admin/', type: 'admin', title: 'Admin Desk' }),
  page({ url: '/email/unsubscribe/', type: 'reader', title: 'Email Settings' }),
  page({ url: '/posts/page/2/', type: 'posts', title: 'Posts Page 2' }),
  page({ url: '/tags/secret/', kind: 'term', type: 'tags', title: 'Secret Tag' }),
  page({ url: '/docs/leaked/', section: 'docs', type: 'docs', title: 'Leaked Draft Source', source: 'drafts/leaked.md' }),
  page({ url: '/docs/shelved/', section: 'docs', type: 'docs', title: 'Shelved Doc', params: { bookHidden: 'true' } }),
];

const documents = new Map(agentMarkdownDocuments(pages).map((document) => [document.path, document.body]));
const search = context7AskSearchParagraph(false);
const pageIndex = context7AskPageIndexSentence();

test('the left menu places llms.txt directly above RSS with its own document icon', async () => {
  const layout = await readFile(new URL('../src/layouts/BookLayout.astro', import.meta.url), 'utf8');
  const menuAt = layout.indexOf('menu: [');
  const menu = layout.slice(menuAt, layout.indexOf('];', menuAt));
  const llms = menu.indexOf("id: 'llms'");
  const rss = menu.indexOf("id: 'rss'");
  assert.ok(llms !== -1 && rss !== -1 && llms < rss);
  const item = menu.slice(llms, rss);
  assert.equal((item.match(/id: '/g) || []).length, 1);
  assert.match(item, /href: '\/llms\.txt'/);
  assert.match(item, /label: 'llms\.txt'/);
  assert.match(item, /icon: '\/llms\.svg'/);
  assert.match(item, /external: true/);
  assert.doesNotMatch(item, /rss\.svg|divider|<hr/);
  assert.doesNotMatch(menu, /<hr|divider/);
  const [icon, rssIcon] = await Promise.all([
    readFile(new URL('../static/llms.svg', import.meta.url), 'utf8'),
    readFile(new URL('../static/rss.svg', import.meta.url), 'utf8'),
  ]);
  assert.notEqual(icon, rssIcon);
  assert.match(icon, /viewBox="0 0 16 16"/);
  assert.match(icon, /stroke="#000"/);
  assert.doesNotMatch(icon, /13\.25 14|M2 2\.75/);
});

test('llms.txt and llms-full.txt index published pages and keep the shared search section', async () => {
  const index = documents.get('/llms.txt');
  const full = documents.get('/llms-full.txt');
  assert.equal(index.startsWith(`# LYon's Blog\n\n> 站点简介\n\n${context7AskSearchSection().trimEnd()}`), true);
  assert.equal(index.includes('Page index:'), false);
  assert.ok(index.indexOf('## Search') < index.indexOf('## Docs'));
  assert.ok(index.indexOf('## Docs') < index.indexOf('## Posts'));
  assert.ok(index.indexOf('## Posts') < index.indexOf('## Weekly'));
  assert.ok(index.indexOf('## Weekly') < index.indexOf('## Links'));
  assert.ok(index.indexOf('## Links') < index.indexOf('## Site'));
  for (const url of ['https://yindongliang.com/docs/', 'https://yindongliang.com/docs/guide/', 'https://yindongliang.com/posts/hello/', 'https://yindongliang.com/about/']) {
    assert.ok(index.includes(`](${url})`), url);
    assert.ok(full.includes(`](${url})`), url);
  }
  assert.ok(full.includes('](https://yindongliang.com/docs/guide/): 指南摘要'));
  assert.ok(full.includes('Markdown: https://yindongliang.com/docs/guide.md'));
  assert.equal(index.includes('指南摘要'), false);
  assert.equal(index.includes('Markdown:'), false);
  for (const secret of ['Secret Draft', 'Hidden Doc', 'Redirected Post', 'Private Note', 'Admin Desk', 'Email Settings', 'Posts Page 2', 'Secret Tag', 'Leaked Draft Source', 'Shelved Doc', 'draft body', 'private body']) {
    assert.equal(index.includes(secret), false, secret);
    assert.equal(full.includes(secret), false, secret);
  }
  const generator = await readFile(new URL('../scripts/lib/agent-markdown.mjs', import.meta.url), 'utf8');
  assert.equal(generator.includes('context7.com'), false);
  assert.equal(generator.includes('ask_'), false);
});

test('published docs and posts have parallel Markdown routes and a Markdown 404', () => {
  const doc = documents.get('/docs/guide.md');
  const post = documents.get('/posts/hello.md');
  assert.equal(documents.get('/docs/guide/index.md'), doc);
  assert.equal(documents.get('/posts/hello/index.md'), post);
  assert.equal(documents.get('/index.md').startsWith(`## Search\n\n${pageIndex}`), true);
  for (const [markdown, title, body] of [[doc, '# Guide', 'Guide body'], [post, '# Hello', 'Post body']]) {
    assert.equal(markdown.startsWith(context7AskSearchSection({ pageIndex: true }).trimEnd()), true);
    assert.ok(markdown.indexOf('## Search') < markdown.indexOf(title));
    assert.ok(markdown.includes(pageIndex));
    assert.ok(markdown.includes(search));
    assert.ok(markdown.includes(body));
  }
  assert.ok(post.indexOf('# Hello') < post.indexOf('## Part'));
  assert.equal(documents.has('/posts/secret-draft.md'), false);
  assert.equal(documents.has('/private/note.md'), false);
  assert.equal(documents.has('/admin.md'), false);
  assert.equal(documents.get('/404.md'), markdownNotFoundDocument());
  assert.equal(markdownNotFoundDocument().startsWith(`## Search\n\n${pageIndex}\n\n${search}`), true);
  assert.ok(markdownNotFoundDocument().includes('# 页面未找到'));
  assert.equal(renderPageMarkdown(pages.find((item) => item.url === '/docs/guide/')), doc);
});

test('Markdown responses are noindex, canonicalize to HTML, and missing Markdown returns the 404 document', async () => {
  assert.equal(htmlPathFromMarkdown('/docs/guide.md'), '/docs/guide/');
  assert.equal(htmlPathFromMarkdown('/docs/guide/index.md'), '/docs/guide/');
  assert.equal(htmlPathFromMarkdown('/index.md'), '/');
  assert.equal(htmlPathFromMarkdown('/404.md'), null);
  assert.equal(markdownCanonicalURL('/posts/hello.md'), 'https://yindongliang.com/posts/hello/');
  const existing = '<https://yindongliang.com/index.xml>; rel="alternate"; type="application/rss+xml"';
  const guide = withMarkdownResponse(new Response('# Guide\n', {
    status: 200,
    headers: { 'content-type': 'text/plain', link: existing, 'x-content-type-options': 'nosniff' },
  }), new Request('https://yindongliang.com/docs/guide.md'));
  assert.equal(guide.status, 200);
  assert.equal(await guide.text(), '# Guide\n');
  assert.equal(guide.headers.get('content-type'), 'text/markdown; charset=utf-8');
  assert.equal(guide.headers.get('x-robots-tag'), 'noindex, follow');
  assert.equal(guide.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(guide.headers.get('link'), `${existing}, <https://yindongliang.com/docs/guide/>; rel="canonical"`);
  const folder = withMarkdownResponse(new Response('same', { status: 200 }), new Request('https://yindongliang.com/docs/guide/index.md'));
  assert.equal(folder.headers.get('link'), '<https://yindongliang.com/docs/guide/>; rel="canonical"');
  const home = withMarkdownResponse(new Response('home', { status: 200 }), new Request('https://yindongliang.com/index.md'));
  assert.equal(home.headers.get('link'), '<https://yindongliang.com/>; rel="canonical"');
  const missing = withMarkdownResponse(new Response('<h1>页面未找到</h1>', {
    status: 404,
    headers: { 'content-type': 'text/html; charset=utf-8', link: existing },
  }), new Request('https://yindongliang.com/missing.md'));
  assert.equal(missing.status, 404);
  assert.equal(await missing.text(), markdownNotFoundDocument());
  assert.equal(missing.headers.get('content-type'), 'text/markdown; charset=utf-8');
  assert.equal(missing.headers.get('x-robots-tag'), 'noindex, follow');
  assert.equal(missing.headers.get('link'), null);
  assert.equal(missing.headers.get('cache-control'), 'no-store');
  const notFoundFile = withMarkdownResponse(new Response(markdownNotFoundDocument(), { status: 200 }), new Request('https://yindongliang.com/404.md'));
  assert.equal(notFoundFile.headers.get('x-robots-tag'), 'noindex, follow');
  assert.equal(notFoundFile.headers.get('link'), null);
  const html = new Response('<!doctype html>', { headers: { 'content-type': 'text/html; charset=utf-8' } });
  assert.equal(withMarkdownResponse(html, new Request('https://yindongliang.com/docs/guide/')), html);
  const listed = withAgentAsset(new Response('index', { status: 200, headers: { 'content-type': 'text/plain' } }), new Request('https://yindongliang.com/llms.txt'));
  assert.equal(listed.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(listed.headers.get('x-robots-tag'), null);
  const production = renderAssetHeaders({ production: true, tags: [] });
  const preview = renderAssetHeaders({ production: false, tags: [] });
  assert.match(production, /\/\*\.md\n  Content-Type: text\/markdown; charset=utf-8\n  X-Robots-Tag: noindex, follow/);
  assert.match(production, /\/llms\.txt\n  Content-Type: text\/plain; charset=utf-8/);
  assert.doesNotMatch(preview, /noindex, follow/);
  for (const path of documents.keys()) assert.equal(includeInSitemap(path), false, path);
  for (const item of pages.filter(isAgentPublicPage)) assert.equal(includeInSitemap(item.url), true, item.url);
});

test('the worker serves Markdown headers without changing HTML Link injection', async () => {
  const source = await readFile(new URL('../worker/lib/site-router.ts', import.meta.url), 'utf8');
  const entry = ts.transpileModule(source.replace(/^import .*;\n/gm, '').replace(/^export /gm, '') + '\nreturn { fetch: (req, env, ctx) => handleSiteRequest(req, env, ctx, { redirects, retirements, unified: false }) };', { compilerOptions: { module: ts.ModuleKind.ESNext } }).outputText;
  const worker = Function('siteOrigin', 'redirects', 'retirements', 'routeRedirectResponse', 'routeRetirementResponse', 'withContext7AskLink', 'withAgentAsset', 'matchesSiteOrigin', 'emailSite', entry)(siteOrigin, {}, {}, routeRedirectResponse, routeRetirementResponse, withContext7AskLink, withAgentAsset, () => false, () => { throw Error('unexpected email'); });
  const env = { ASSETS: { async fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === '/missing.md') return new Response('<html>missing</html>', { status: 404, headers: { 'content-type': 'text/html' } });
    if (pathname === '/docs/guide.md') return new Response(documents.get('/docs/guide.md'), { status: 200, headers: { 'content-type': 'text/plain' } });
    return new Response('<!doctype html>', { headers: { 'content-type': 'text/html; charset=utf-8', link: '<https://yindongliang.com/index.xml>; rel="alternate"' } });
  } } };
  const guide = await worker.fetch(new Request('https://yindongliang.com/docs/guide.md'), env);
  assert.equal(guide.headers.get('x-robots-tag'), 'noindex, follow');
  assert.equal(guide.headers.get('content-type'), 'text/markdown; charset=utf-8');
  assert.equal(guide.headers.get('link'), '<https://yindongliang.com/docs/guide/>; rel="canonical"');
  assert.equal(await guide.text(), documents.get('/docs/guide.md'));
  const missing = await worker.fetch(new Request('https://yindongliang.com/missing.md'), env);
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get('x-robots-tag'), 'noindex, follow');
  assert.equal(missing.headers.get('link'), null);
  assert.match(await missing.text(), /# 页面未找到/);
  const home = await worker.fetch(new Request('https://yindongliang.com/'), env);
  assert.equal(home.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.match(home.headers.get('link'), /rel="alternate"/);
  assert.match(home.headers.get('link'), /rel="search"/);
  assert.equal(home.headers.get('x-robots-tag'), null);
});
