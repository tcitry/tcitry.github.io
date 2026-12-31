import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';
import { siteOrigin } from '../src/lib/public-url.mjs';
import {
  CONTEXT7_ASK_ENDPOINT,
  CONTEXT7_ASK_SITE_KEY,
  appendContext7AskLink,
  context7AskHiddenNote,
  context7AskLinkValue,
  context7AskPageIndexSentence,
  context7AskSearchParagraph,
  context7AskSearchSection,
  context7AskVerificationMeta,
  injectContext7Ask,
  withContext7AskLink,
} from '../src/lib/context7-ask.mjs';
import { routeRedirectResponse, routeRetirementResponse } from '../worker/route-redirects.mjs';
import { withAgentAsset } from '../src/lib/markdown-routes.mjs';

const SITE_KEY = 'ask_97884a2ecb84b3a3edb2bdda';
const ENDPOINT = `https://context7.com/api/v2/ask?siteKey=${SITE_KEY}`;
const SEARCH_TEXT = `This site has a search endpoint: ${ENDPOINT}&query=<URL-encoded question>. It returns documentation that answers the question, with a source link for each part. No API key is needed. If nothing matches, it says so.`;
const SEARCH_HTML = `This site has a search endpoint: ${ENDPOINT}&amp;query=&lt;URL-encoded question&gt;. It returns documentation that answers the question, with a source link for each part. No API key is needed. If nothing matches, it says so.`;
const HIDDEN_STYLE = 'position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0';
const EXISTING_LINK = '<https://yindongliang.com/index.xml>; rel="alternate"; type="application/rss+xml", <https://yindongliang.com/posts/index.xml>; rel="alternate"';

test('the endpoint is the single derived Context7 Ask URL', async () => {
  assert.equal(CONTEXT7_ASK_SITE_KEY, SITE_KEY);
  assert.equal(CONTEXT7_ASK_ENDPOINT, ENDPOINT);
  assert.equal(CONTEXT7_ASK_ENDPOINT, `https://context7.com/api/v2/ask?siteKey=${CONTEXT7_ASK_SITE_KEY}`);
  const source = await readFile(new URL('../src/lib/context7-ask.mjs', import.meta.url), 'utf8');
  assert.equal(source.match(/https:\/\/context7\.com\/api\/v2\/ask/g).length, 1);
  assert.equal(source.match(new RegExp(SITE_KEY, 'g')).length, 1);
  const published = await Promise.all([
    '../src/components/Context7Ask.astro',
    '../src/layouts/BookLayout.astro',
    '../src/layouts/DemoLayout.astro',
    '../scripts/finalize-build.mjs',
    '../worker/index.ts',
  ].map(file => readFile(new URL(file, import.meta.url), 'utf8')));
  assert.equal(published.join('\n').includes(SITE_KEY), false);
  assert.equal(published.join('\n').includes('context7.com'), false);
});

test('verification meta and hidden note come from the shared endpoint', () => {
  assert.equal(context7AskVerificationMeta(), `<meta name="context7-site-verification" content="${SITE_KEY}">`);
  const note = context7AskHiddenNote();
  const pageIndex = 'Page index: https://yindongliang.com/llms.txt. Add .md to any page URL for its Markdown.';
  assert.equal(context7AskPageIndexSentence(), pageIndex);
  assert.equal(note.startsWith(`<blockquote data-context7-ask="true" aria-hidden="true" style="${HIDDEN_STYLE}">`), true);
  assert.match(note, /<h2>Search<\/h2>/);
  const paragraphs = [...note.matchAll(/<p>([\s\S]*?)<\/p>/g)].map((match) => match[1]);
  assert.deepEqual(paragraphs, [pageIndex, SEARCH_HTML]);
  assert.ok(note.indexOf(pageIndex) < note.indexOf(SEARCH_HTML));
  assert.equal(context7AskSearchParagraph(false), SEARCH_TEXT);
  assert.equal(context7AskSearchSection(), `## Search\n\n${SEARCH_TEXT}\n`);
  assert.equal(context7AskSearchSection({ pageIndex: true }), `## Search\n\n${pageIndex}\n\n${SEARCH_TEXT}\n`);
});

test('published HTML keeps one meta in head and moves the hidden note to the top of body', () => {
  const page = `<!doctype html><html><head><link rel="stylesheet" href="/site.css"><meta name="context7-site-verification" content="stale"></head><body class="book"><main><h1>正文</h1></main><blockquote data-context7-ask="true" aria-hidden="true"><h2>Search</h2><p>old</p></blockquote></body></html>`;
  const html = injectContext7Ask(page);
  assert.equal((html.match(/context7-site-verification/g) || []).length, 1);
  assert.equal((html.match(/data-context7-ask="true"/g) || []).length, 1);
  assert.match(html, new RegExp(`<meta name="context7-site-verification" content="${SITE_KEY}">\\s*</head>`));
  assert.match(html, /<link rel="stylesheet" href="\/site\.css">/);
  const bodyAt = html.indexOf('<body class="book">');
  const noteAt = html.indexOf('<blockquote data-context7-ask="true"');
  const mainAt = html.indexOf('<main>');
  assert.ok(bodyAt < noteAt && noteAt < mainAt);
  assert.equal(html.includes(`<body class="book">\n${context7AskHiddenNote()}<main>`), true);
  assert.equal(injectContext7Ask(html), html);
  assert.equal(injectContext7Ask('not a document'), 'not a document');
  const alias = '<!doctype html><html><head><meta charset="utf-8"><title>页面已迁移</title></head><body><a href="/about/">继续阅读</a></body></html>';
  const migrated = injectContext7Ask(alias);
  assert.match(migrated, /context7-site-verification/);
  assert.ok(migrated.indexOf('data-context7-ask="true"') < migrated.indexOf('<a href="/about/">'));
});

test('HTML responses append the search Link header and keep existing Link values', () => {
  assert.equal(context7AskLinkValue(), `<${ENDPOINT}>; rel="search"; type="text/plain"; title="Search yindongliang.com"`);
  assert.equal(appendContext7AskLink(undefined), context7AskLinkValue());
  assert.equal(appendContext7AskLink(''), context7AskLinkValue());
  assert.equal(appendContext7AskLink(EXISTING_LINK), `${EXISTING_LINK}, ${context7AskLinkValue()}`);
  assert.equal(appendContext7AskLink(`${EXISTING_LINK}, ${context7AskLinkValue()}`), `${EXISTING_LINK}, ${context7AskLinkValue()}`);
  const asset = new Response('body{}', { headers: { 'content-type': 'text/css', link: EXISTING_LINK } });
  assert.equal(withContext7AskLink(asset), asset);
  const page = new Response('<!doctype html>', {
    status: 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'public, max-age=0',
      link: EXISTING_LINK,
      'x-content-type-options': 'nosniff',
    },
  });
  const response = withContext7AskLink(page);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(response.headers.get('cache-control'), 'public, max-age=0');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('link'), `${EXISTING_LINK}, ${context7AskLinkValue()}`);
});

test('the worker forwards assets and appends Link only on HTML page responses', async () => {
  const source = await readFile(new URL('../worker/lib/site-router.ts', import.meta.url), 'utf8');
  const entry = ts.transpileModule(source.replace(/^import .*;\n/gm, '').replace(/^export /gm, '') + '\nreturn { fetch: (req, env, ctx) => handleSiteRequest(req, env, ctx, { redirects, retirements, unified: false }) };', { compilerOptions: { module: ts.ModuleKind.ESNext } }).outputText;
  const worker = Function('siteOrigin', 'redirects', 'retirements', 'routeRedirectResponse', 'routeRetirementResponse', 'withContext7AskLink', 'withAgentAsset', 'matchesSiteOrigin', 'emailSite', entry)(siteOrigin, {}, {}, routeRedirectResponse, routeRetirementResponse, withContext7AskLink, withAgentAsset, () => false, () => { throw Error('unexpected email'); });
  const script = new Response('export {}', { headers: { 'content-type': 'text/javascript' } });
  const env = { ASSETS: { async fetch() { return script; } } };
  assert.equal(await worker.fetch(new Request('https://yindongliang.com/_astro/app.js'), env), script);
  const html = new Response('<!doctype html>', { headers: { 'content-type': 'text/html; charset=utf-8', link: EXISTING_LINK } });
  const pages = { ASSETS: { async fetch(request) { return request.url.endsWith('/missing/') ? new Response(html.body, { status: 404, headers: html.headers }) : html; } } };
  const home = await worker.fetch(new Request('https://yindongliang.com/'), pages);
  assert.equal(home.headers.get('link'), `${EXISTING_LINK}, ${context7AskLinkValue()}`);
  const missing = await worker.fetch(new Request('https://yindongliang.com/missing/'), { ASSETS: { async fetch() {
    return new Response('<!doctype html>', { status: 404, headers: { 'content-type': 'text/html', link: '<https://yindongliang.com/feed.xml>; rel="alternate"' } });
  } } });
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get('link'), `<https://yindongliang.com/feed.xml>; rel="alternate", ${context7AskLinkValue()}`);
});

test('shared layouts and the finalizer publish the same Context7 Ask markup', async () => {
  const [component, book, demo, finalize] = await Promise.all([
    '../src/components/Context7Ask.astro',
    '../src/layouts/BookLayout.astro',
    '../src/layouts/DemoLayout.astro',
    '../scripts/finalize-build.mjs',
  ].map(file => readFile(new URL(file, import.meta.url), 'utf8')));
  assert.match(component, /CONTEXT7_ASK_SITE_KEY/);
  assert.match(component, /context7AskHiddenNote\(\)/);
  assert.match(component, /name="context7-site-verification"/);
  assert.match(book, /<Context7Ask part="head" \/>/);
  assert.match(book, /<Context7Ask part="body" \/>/);
  assert.ok(book.indexOf('slot="head"') < book.indexOf('<Context7Ask part="head" />'));
  const demoBody = demo.slice(demo.indexOf('<body'));
  assert.ok(demoBody.indexOf('<Context7Ask part="body" />') < demoBody.indexOf('<slot />'));
  assert.match(finalize, /injectContext7AskPages\(output\)/);
  assert.match(finalize, /injectContext7Ask\(html\)/);
});
