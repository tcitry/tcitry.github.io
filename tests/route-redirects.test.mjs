import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';
import { generateRouteRedirects, lowercaseRoute, STATIC_REDIRECT_LIMIT } from '../scripts/route-redirects.mjs';
import { routeRedirectResponse, routeRetirementResponse } from '../worker/route-redirects.mjs';
import { withContext7AskLink } from '../src/lib/context7-ask.mjs';
import { withAgentAsset } from '../src/lib/markdown-routes.mjs';
import { assertSitemapLocations } from '../scripts/verify-deployment.mjs';

const generate = (urls, aliases = []) => generateRouteRedirects(urls.map(url => ({ url })), aliases);
const hit = '/docs/Apple/SwiftUI/Method/allowsHitTesting/';
const grid = '/docs/Apple/SwiftUI/View/Grid/';

test('real canonical routes generate exact casing and Xcode redirects in both slash forms', () => {
  const { workerRules, staticRules } = generate([hit, grid, '/tags/SwiftUI/']);
  for (const from of ['/docs/apple/swiftui/method/allowshittesting/', '/docs/apple/swiftui/method/allowshittesting']) assert.equal(workerRules[from], hit);
  for (const from of ['/docs/Xcode/SwiftUI/View/Grid/', '/docs/Xcode/SwiftUI/View/Grid']) assert.equal(workerRules[from], grid);
  assert.equal(workerRules['/tags/swiftui'], '/tags/SwiftUI/');
  for (const url of [grid, '/docs/Apple/SwiftUI/Bindable/', '/docs/Xcode/SwiftUI/Bindable/', '/docs/Xcode/SwiftUI/onPreferenceChange/']) assert.ok(!Object.hasOwn(workerRules, url));
  assert.equal(staticRules.length, 0, 'Automatic rules use the Worker, leaving the static quota for aliases');
});

test('escaping preserves plus signs, Chinese, escaped separators and percent literals', () => {
  assert.equal(lowercaseRoute('/docs/C-C%2B%2B/%E7%B3%BB%E7%BB%9F/'), '/docs/c-c%2B%2B/%E7%B3%BB%E7%BB%9F/');
  const { workerRules } = generate(['/docs/C-C++/系统/', '/docs/Upper/%252B/', '/docs/Upper/A%2FB/']);
  assert.equal(workerRules['/docs/c-c%2B%2B/%E7%B3%BB%E7%BB%9F'], '/docs/C-C%2B%2B/%E7%B3%BB%E7%BB%9F/');
  // %25 remains escaped; the following literal B lowercases like other text.
  assert.equal(workerRules['/docs/upper/%252b/'], '/docs/Upper/%252B/');
  assert.equal(workerRules['/docs/upper/a%2Fb/'], '/docs/Upper/A%2FB/');
  assert.ok(!Object.hasOwn(workerRules, '/docs/upper/a/b/'));
});

test('canonical lowercase routes are protected and ambiguous destinations fail the build', () => {
  const { workerRules, skippedCanonical } = generate(['/docs/Foo/', '/docs/foo/']);
  assert.deepEqual(workerRules, {});
  assert.deepEqual(skippedCanonical, [{ from: '/docs/foo/', to: '/docs/Foo/' }]);
  assert.throws(() => generate(['/docs/FOO/', '/docs/Foo/']), /Ambiguous lowercase redirect/);
});

test('explicit aliases retain priority, deduplicate and point only to real routes', () => {
  const alias = '/docs/frontend/angular/';
  const target = '/docs/Frontend/Angular/angular/';
  const aliases = [[alias, target], [alias, target], ['/docs/Frontend/Angular/', target]];
  const { workerRules, staticRules, preservedAliases } = generate(['/docs/Frontend/Angular/', target], aliases);
  assert.equal(workerRules[alias], target);
  assert.equal(workerRules[alias.slice(0, -1)], target);
  assert.deepEqual(staticRules, [{ from: alias, to: target, status: 301 }]);
  assert.equal(preservedAliases.length, 2);
  assert.throws(() => generate([target], [[alias, '/missing/']]), /no canonical destination/);
  assert.throws(() => generate([target, '/other/'], [[alias, target], [alias, '/other/']]), /Conflicting aliases/);
});

test('Cloudflare static limits fail explicitly while large automatic maps need no truncation', () => {
  const aliases = Array.from({ length: STATIC_REDIRECT_LIMIT }, (_, i) => [`/old-${i}/`, '/']);
  assert.equal(generate(['/'], aliases).staticRules.length, STATIC_REDIRECT_LIMIT);
  assert.throws(() => generate(['/'], [...aliases, ['/one-too-many/', '/']]), /static redirect limit exceeded/);
  assert.throws(() => generate(['/'], [[`/${'x'.repeat(1000)}/`, '/']]), /line too long/);
  const result = generate(Array.from({ length: 1100 }, (_, i) => `/docs/Upper-${i}/`));
  assert.equal(Object.keys(result.workerRules).length, 2200);
  assert.equal(result.staticRules.length, 0);
});

test('Worker returns one 301 with canonical escaping and preserves queries for GET and HEAD', () => {
  const { workerRules } = generate([hit, '/docs/C-C++/系统/']);
  for (const method of ['GET', 'HEAD']) {
    const response = routeRedirectResponse(new Request('https://example.com/docs/apple/swiftui/method/allowshittesting?next=%2Ffoo%2B&x=1', { method }), workerRules);
    assert.equal(response.status, 301);
    assert.equal(response.headers.get('location'), `${hit}?next=%2Ffoo%2B&x=1`);
    assert.equal(response.body, null);
  }
  const response = routeRedirectResponse(new Request('https://example.com/docs/c-c++/系统'), workerRules);
  assert.equal(response.headers.get('location'), '/docs/C-C%2B%2B/%E7%B3%BB%E7%BB%9F/');
  assert.equal(routeRedirectResponse(new Request('https://example.com/docs/c-c%2b%2b/系统/'), workerRules).status, 301);
});

test('explicit file migrations preserve the pathname and query', () => {
  const feed = '/docs/Apple/SwiftUI/Data/index.xml';
  const oldFeed = '/docs/Apple/SwiftUI/Modal-Data/index.xml';
  const oldMarkdown = '/docs/Old%20URL.md';
  const { workerRules } = generateRouteRedirects([{ url: feed }, { url: hit }], [], [
    [oldFeed, feed], [oldMarkdown, hit],
  ]);
  assert.deepEqual(Object.entries(workerRules).filter(([from]) => from.endsWith('.xml') || from.includes('.md')), [
    [oldFeed, feed], [oldMarkdown, hit],
  ]);
  assert.equal(routeRedirectResponse(new Request(`https://example.com${oldFeed}?reader=1`), workerRules).headers.get('location'), `${feed}?reader=1`);
  assert.equal(routeRedirectResponse(new Request(`https://example.com${oldFeed}/`), workerRules), null);
});

test('Worker leaves canonical, missing, malformed, inherited and non-read requests to assets', () => {
  const { workerRules } = generate([hit]);
  for (const url of [hit, '/docs/apple/missing/', '/docs/%invalid/', '/constructor', '/__proto__']) {
    assert.equal(routeRedirectResponse(new Request(`https://example.com${url}`), workerRules), null);
  }
  for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS']) {
    assert.equal(routeRedirectResponse(new Request('https://example.com/docs/apple/swiftui/method/allowshittesting', { method }), workerRules), null);
  }
});

test('Worker entry redirects before ASSETS, preserves API 404s and forwards other requests', async () => {
  // Evaluate the actual entry with a fixture map, without requiring a full site
  // build just to run unit tests. TypeScript is already a direct dev dependency.
  const source = await readFile(new URL('../worker/lib/site-router.ts', import.meta.url), 'utf8');
  const { workerRules } = generate([hit, grid]);
  const entry = ts.transpileModule(source.replace(/^import .*;\n/gm, '').replace(/^export /gm, '') + '\nreturn { fetch: (req, env, ctx) => handleSiteRequest(req, env, ctx, { redirects, retirements, unified: false }) };', { compilerOptions: { module: ts.ModuleKind.ESNext } }).outputText;
  const origin = 'https://yindongliang.com';
  const key = 'a'.repeat(32);
  const verify = async (url, options) => {
    assert.equal(url, 'https://fixture.convex.site/indexnow/verify');
    assert.equal(options.headers, undefined);
    assert.equal(options.redirect, 'manual');
    if (options.body === 'c'.repeat(32)) return Response.redirect('https://example.com/', 302);
    return new Response(null, {status: options.body === key ? 204 : 404});
  };
  const worker = Function('siteOrigin', 'fetch', 'redirects', 'retirements', 'routeRedirectResponse', 'routeRetirementResponse', 'withContext7AskLink', 'withAgentAsset', 'matchesSiteOrigin', 'emailSite', entry)(origin, verify, workerRules, { '/gone/': 410 }, routeRedirectResponse, routeRetirementResponse, withContext7AskLink, withAgentAsset, () => false, () => { throw Error('unexpected email'); });
  const calls = [];
  const assetResponse = new Response('asset', { status: 200 });
  const env = { ASSETS: { async fetch(request) { calls.push(request); return assetResponse; } } };
  const proofEnv = {...env, PUBLIC_CONVEX_URL: 'https://fixture.convex.cloud'};
  const proof = await worker.fetch(new Request(origin + '/indexnow-' + key + '.txt', {headers:{cookie:'untrusted'}}), proofEnv);
  assert.equal(proof.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(await proof.text(), key);
  assert.equal((await worker.fetch(new Request(origin + '/indexnow-' + 'b'.repeat(32) + '.txt'), proofEnv)).status, 404);
  const redirected = await worker.fetch(new Request(origin + '/indexnow-' + 'c'.repeat(32) + '.txt'), proofEnv);
  assert.equal(redirected.status, 503);
  assert.equal(await redirected.text(), '');
  const redirect = await worker.fetch(new Request('https://example.com/docs/apple/swiftui/method/allowshittesting'), env);
  assert.equal(redirect.status, 301);
  assert.equal(redirect.headers.get('location'), hit);
  const api = await worker.fetch(new Request('https://example.com/api/old'), env);
  assert.equal(api.status, 404);
  assert.equal(api.headers.get('cache-control'), 'no-store');
  assert.equal(calls.length, 0);
  const gone = await worker.fetch(new Request('https://example.com/gone/'), env);
  assert.equal(gone.status, 410);
  assert.equal(calls.length, 0);
  for (const url of [grid, '/missing/', '/_astro/example.js']) {
    const request = new Request(`https://example.com${url}`);
    assert.equal(await worker.fetch(request, env), assetResponse);
    assert.equal(calls.at(-1), request);
  }
});

test('canonical HTML and pure assets use asset-first routing, misses fall back to the Worker', async () => {
  const { assets } = JSON.parse(await readFile(new URL('../wrangler.jsonc', import.meta.url), 'utf8'));
  assert.deepEqual(assets.run_worker_first, ['/api/*', '/*.md', '/_a7s/*', '/404/', '/email/unsubscribe', '/email/unsubscribe/']);
  assert.equal(assets.not_found_handling ?? 'none', 'none', 'Browser navigation misses must reach the Worker');
  assert.equal(assets.html_handling, 'force-trailing-slash');
});

test('rewritten crawler visits use the same canonical page and send one sanitized background event', async () => {
  const source = await readFile(new URL('../worker/lib/site-router.ts', import.meta.url), 'utf8');
  const entry = ts.transpileModule(source.replace(/^import .*;\n/gm, '').replace(/^export /gm, '') + '\nreturn { fetch: (req, env, ctx) => handleSiteRequest(req, env, ctx, { redirects, retirements, unified: false }) };', {compilerOptions:{module:ts.ModuleKind.ESNext}}).outputText;
  const origin = 'https://yindongliang.com';
  const events = [], assets = [], background = [];
  const collect = async (url, options) => {
    events.push({url, options});
    return Response.json({accepted:1, dropped:0}, {status:202});
  };
  const worker = Function('siteOrigin', 'fetch', 'redirects', 'retirements', 'routeRedirectResponse', 'routeRetirementResponse', 'withContext7AskLink', 'withAgentAsset', 'matchesSiteOrigin', 'emailSite', entry)(origin, collect, generate([hit]).workerRules, {}, routeRedirectResponse, routeRetirementResponse, withContext7AskLink, withAgentAsset, () => false, () => { throw Error('unexpected email'); });
  const env = {A7S_SECRET_KEY:'fixture', ASSETS:{async fetch(request) {
    const url = new URL(request.url);
    assets.push(url.pathname + url.search);
    if (url.pathname === '/missing/') return new Response(null, {status:404});
    return new Response(url.pathname === '/404/' ? 'custom missing' : 'article', {headers:{'content-type':'text/html'}});
  }}};
  const fetchPage = (path, ua = 'GPTBot', extra = {}, target = env) => worker.fetch(new Request(origin + path, {headers:{
    'user-agent':ua, 'cf-connecting-ip':'192.0.2.1', cookie:'private', referer:'https://example.com/path?private', ...extra,
  }}), target, {waitUntil(work) {background.push(work);}});
  const page = await fetchPage('/_a7s' + hit + '?private=1');
  assert.equal(await page.text(), 'article');
  assert.equal(page.headers.get('x-blog-route'), 'crawler');
  assert.deepEqual(assets, [hit + '?private=1']);
  assert.equal(background.length, 1);
  await Promise.all(background);
  assert.equal(events.length, 1);
  const [{url,options}] = events;
  assert.equal(url, 'https://a7s.ai/api/collect');
  assert.equal(options.redirect, 'manual');
  assert.deepEqual(options.headers, {Authorization:'Bearer fixture', 'Content-Type':'application/json'});
  const [event] = JSON.parse(options.body).events;
  assert.deepEqual(event, {t:event.t, u:origin+hit, ua:'GPTBot', ip:'192.0.2.1', r:'https://example.com', st:200});
  assert.equal((await fetchPage('/_a7s'+hit, 'Mozilla/5.0')).status, 404);
  assert.equal((await fetchPage('/_a7s/_a7s/')).status, 404);
  assert.equal((await fetchPage('/_a7s//example.org/')).status, 404);
  assert.equal((await fetchPage('/_a7s'+hit.toLowerCase()+'?q=1')).headers.get('location'), hit+'?q=1');
  const missing = await fetchPage('/_a7s/missing/');
  assert.equal(missing.status, 404);
  assert.equal(await missing.text(), 'custom missing');
  // The bundled email entry has its own crawler and privacy test.
  for (const path of ['/api/missing', '/favicon.ico']) await fetchPage('/_a7s'+path);
  assert.equal((await fetchPage('/_a7s'+hit, 'GPTBot', {}, {ASSETS:env.ASSETS})).status, 200);
  assert.equal(events.length, 1);
  await fetchPage('/_a7s/', 'Mozilla/5.0', {'signature-agent':'"https://example.com"'});
  await Promise.all(background);
  assert.equal(events.length, 2);
  assert.equal(JSON.parse(events[1].options.body).events[0].sa, '"https://example.com"');
});

test('sitemap may list only canonical targets, never a Worker redirect source', () => {
  const { workerRules } = generate([hit]);
  const redirects = Object.entries(workerRules).map(([from, to]) => ({ from, to, status: 301 }));
  const canonical = `https://yindongliang.com${hit}`;
  assertSitemapLocations([canonical], { canonicalOf: () => [canonical], redirects });
  const wrong = 'https://yindongliang.com/docs/apple/swiftui/method/allowshittesting/';
  assert.throws(() => assertSitemapLocations([wrong], { canonicalOf: () => [wrong], redirects }), /redirects source/);
});
