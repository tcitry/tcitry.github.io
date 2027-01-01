import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import {
  assetReferences,
  assertHtmlIndexing,
  assertNotFound,
  assertPublishedHtmlPage,
  caseVariantDirectoryConflicts,
  assertPagefindEntryMatches,
  removedAuthRoutes,
  hashedAstroAssets,
  pagefindAssetsFromEntry,
  publishedAssetPaths,
  retryUntil,
  waitForPublishedPagefindEntry,
  waitForPublishedRelease,
} from '../scripts/verify-deployment.mjs';

const stalePage = '/_astro/page.NG88OkOd.js';
const livePage = '/_astro/page.D-Bdcy3v.js';
const sharedCss = '/_astro/shared.AAAAAAAA.css';
const json = body => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const html = (assets, extras = '') => `${assets.map(asset => asset.endsWith('.css')
  ? `<link rel="stylesheet" href="${asset}">`
  : `<script type="module" src="${asset}"></script>`).join('')}${extras}`;

test('removed authentication routes require a genuine custom 404, including the former callback', () => {
  const notFound = {status: 404, body: '<h1>页面未找到</h1>'};
  assert.ok(removedAuthRoutes.includes('/sso-callback/'));
  for (const route of [...removedAuthRoutes, '/sso-callback']) {
    assert.doesNotThrow(() => assertNotFound(notFound, route));
    for (const status of [200, 301, 302, 307, 308]) {
      assert.throws(() => assertNotFound({...notFound, status}, route), /real HTTP 404/);
    }
    assert.throws(() => assertNotFound({status: 404, body: '<h1>Sign in</h1>'}, route), /Custom 404 missing/);
  }
});

test('assetReferences reads hashed scripts, stylesheets and island URLs', () => {
  const refs = assetReferences(`
    <link rel="stylesheet" href="${sharedCss}">
    <link rel="modulepreload" href="${livePage}">
    <link rel="canonical" href="https://yindongliang.com/">
    <script type="module" src="${livePage}"></script>
    <img src="/logo.gif">
    <astro-island component-url="/_astro/SidebarTools.B8PHxu8Y.js" renderer-url="/_astro/client.DCBG4Bjx.js"></astro-island>
  `, '/');
  assert.deepEqual(refs.sort(), [
    '/_astro/SidebarTools.B8PHxu8Y.js',
    '/_astro/client.DCBG4Bjx.js',
    livePage,
    sharedCss,
    '/logo.gif',
  ].sort());
  assert.deepEqual(hashedAstroAssets(refs).sort(), [
    '/_astro/SidebarTools.B8PHxu8Y.js',
    '/_astro/client.DCBG4Bjx.js',
    livePage,
    sharedCss,
  ].sort());
});

test('published asset checks skip cached hashed filenames this release did not emit', () => {
  const publishedHtml = html([stalePage, sharedCss], '<link rel="icon" href="/favicon.ico">');
  const localHtml = html([livePage, sharedCss]);
  assert.deepEqual(publishedAssetPaths({ publishedHtml, localHtml, route: '/' }).sort(), [
    livePage,
    sharedCss,
    '/favicon.ico',
  ].sort());
  assert.ok(!publishedAssetPaths({ publishedHtml, localHtml, route: '/' }).includes(stalePage));
});

test('published asset checks keep this release hashed files even when live HTML is still stale', () => {
  const assets = publishedAssetPaths({
    publishedHtml: html([stalePage]),
    localHtml: html([livePage, '/_astro/BlogSearch.astro_astro_type_script_index_0_lang.D5_o2ke_.js']),
    route: '/',
  });
  assert.deepEqual(hashedAstroAssets(assets).sort(), [
    livePage,
    '/_astro/BlogSearch.astro_astro_type_script_index_0_lang.D5_o2ke_.js',
  ].sort());
});

const archivesNav = (apple) => `<nav aria-label="主导航"><ul><li><a href="/archives/">Archives</a></li></ul><hr><ul><li><a href="/docs/">Docs</a></li><li>${apple}</li></ul></nav>`;
const htmlResponse = (body, contentType = 'text/html; charset=utf-8') => ({
  status: 200,
  headers: new Headers({ 'content-type': contentType }),
  body,
});

test('published page retry refetches a stale docs sidebar and still fails a real mismatch', async () => {
  const expected = { expectedKeys: ['\nApple'] };
  const stale = htmlResponse(archivesNav('<a href="/docs/Apple/">Apple</a>'));
  const live = htmlResponse(archivesNav('<a role="button">Apple</a>'));
  const bodies = [stale, live];
  let hits = 0;
  const response = await retryUntil(async () => {
    const next = bodies[Math.min(hits, bodies.length - 1)];
    hits += 1;
    return assertPublishedHtmlPage(next, '/archives/', expected);
  }, { attempts: 8, delayMs: 0, sleep: async () => {} });
  assert.equal(hits, 2);
  assert.equal(response.body, live.body);

  await assert.rejects(() => retryUntil(async () => {
    return assertPublishedHtmlPage(stale, '/archives/', expected);
  }, { attempts: 2, delayMs: 0, sleep: async () => {} }), /Docs sidebar scope mismatch: \/archives\//);
});

test('the post-deploy page retry owns the docs sidebar scope check', () => {
  const source = readFileSync(new URL('../scripts/verify-deployment.mjs', import.meta.url), 'utf8');
  const pages = source.slice(source.indexOf('await batches([...selected]'), source.indexOf("}, 'Pages')"));
  const callbackStart = pages.indexOf('await ready(assetPathname(route)');
  const callbackEnd = pages.indexOf('assertCanonical');
  assert.ok(callbackStart >= 0 && callbackEnd > callbackStart);
  assert.match(pages.slice(callbackStart, callbackEnd), /assertPublishedHtmlPage\(/);
  assert.doesNotMatch(pages.slice(callbackEnd), /assertDocsSidebarScope\(/);
});

test('retryUntil recovers from transient assertion failures and still fails persistent ones', async () => {
  const delays = [];
  let hits = 0;
  assert.equal(await retryUntil(async () => {
    hits += 1;
    if (hits < 3) {
      assert.equal(404, 200, `Asset status: ${stalePage}`);
    }
    return 'ok';
  }, { attempts: 4, delayMs: 25, sleep: async ms => { delays.push(ms); } }), 'ok');
  assert.equal(hits, 3);
  assert.deepEqual(delays, [25, 25]);

  await assert.rejects(() => retryUntil(async () => {
    assert.equal(404, 200, `Asset status: ${stalePage}`);
  }, { attempts: 3, delayMs: 0, sleep: async () => {} }), /Asset status: \/_astro\/page\.NG88OkOd\.js/);
});

test('waitForPublishedRelease waits for the marker to match this revision then still fails a stuck previous revision', async () => {
  const expected = { siteCommit: 'a'.repeat(40), contentCommit: 'b'.repeat(40) };
  const requests = [];
  let generation = 0;
  const fetchImpl = async url => {
    requests.push(String(url));
    generation += 1;
    const marker = generation < 3
      ? { siteCommit: 'c'.repeat(40), contentCommit: expected.contentCommit }
      : expected;
    return json(marker);
  };
  const marker = await waitForPublishedRelease({
    origin: 'https://yindongliang.com', expected, fetchImpl, attempts: 4, delayMs: 0, sleep: async () => {},
  });
  assert.deepEqual(marker, expected);
  assert.equal(requests.length, 3);
  assert.match(requests[0], /\/blog-release\.json\?verify=a{40}-1$/);

  const stuck = async url => {
    assert.match(String(url), /blog-release\.json\?verify=/);
    return json({ siteCommit: 'c'.repeat(40), contentCommit: expected.contentCommit });
  };
  await assert.rejects(() => waitForPublishedRelease({
    origin: 'https://yindongliang.com', expected, fetchImpl: stuck, attempts: 2, delayMs: 0, sleep: async () => {},
  }), /has not switched to this reviewed release/);
});

test('waitForPublishedRelease defaults wait beyond eight attempts until both revisions match', async () => {
  const expected = { siteCommit: 'a'.repeat(40), contentCommit: 'b'.repeat(40) };
  const delays = [];
  let requests = 0;
  const marker = await waitForPublishedRelease({
    origin: 'https://yindongliang.com', expected,
    fetchImpl: async () => {
      requests += 1;
      if (requests <= 8) return json({ siteCommit: 'c'.repeat(40), contentCommit: expected.contentCommit });
      if (requests === 9) return json({ siteCommit: expected.siteCommit, contentCommit: 'd'.repeat(40) });
      return json(expected);
    },
    sleep: async ms => { delays.push(ms); },
  });
  assert.deepEqual(marker, expected);
  assert.equal(requests, 10);
  assert.deepEqual(delays, Array(9).fill(10000));
});

test('waitForPublishedRelease defaults fail a stuck previous revision after the propagation allowance', async () => {
  const expected = { siteCommit: 'a'.repeat(40), contentCommit: 'b'.repeat(40) };
  const delays = [];
  let requests = 0;
  await assert.rejects(() => waitForPublishedRelease({
    origin: 'https://yindongliang.com', expected,
    fetchImpl: async () => {
      requests += 1;
      return json({ siteCommit: 'c'.repeat(40), contentCommit: expected.contentCommit });
    },
    sleep: async ms => { delays.push(ms); },
  }), /has not switched to this reviewed release/);
  assert.equal(requests, 31);
  assert.deepEqual(delays, Array(30).fill(10000));
  assert.equal(delays.reduce((total, ms) => total + ms, 0), 300000);
});

const pagefindEntry = (hash, wasm = 'unknown') => ({
  languages: {
    'zh-cn': { hash: `zh-cn_${hash}`, wasm, page_count: 42 },
  },
});

test('waitForPublishedPagefindEntry waits for a stale live entry to match this release', async () => {
  const expected = pagefindEntry('d45d35214ec84', 'abc123');
  const stale = pagefindEntry('a86b1ab05aa7d', 'old456');
  const requests = [];
  let generation = 0;
  const fetchImpl = async url => {
    requests.push(String(url));
    generation += 1;
    const entry = generation < 3 ? stale : expected;
    return json(entry);
  };
  const live = await waitForPublishedPagefindEntry({
    origin: 'https://yindongliang.com', expected, fetchImpl, releaseToken: 'a'.repeat(40),
    attempts: 4, delayMs: 0, sleep: async () => {},
  });
  assert.deepEqual(live, expected);
  assert.equal(requests.length, 3);
  assert.match(requests[0], /\/pagefind\/pagefind-entry\.json\?verify=a{40}-1$/);
  assert.deepEqual(pagefindAssetsFromEntry(expected), [
    '/pagefind/pagefind.zh-cn_d45d35214ec84.pf_meta',
    '/pagefind/wasm.abc123.pagefind',
  ]);
});

test('waitForPublishedPagefindEntry fails with expected vs live hashes when propagation never converges', async () => {
  const expected = pagefindEntry('d45d35214ec84', 'abc123');
  const stale = pagefindEntry('a86b1ab05aa7d', 'old456');
  await assert.rejects(() => waitForPublishedPagefindEntry({
    origin: 'https://yindongliang.com', expected, fetchImpl: async () => json(stale),
    attempts: 2, delayMs: 0, sleep: async () => {},
  }), /expected hash zh-cn_d45d35214ec84 wasm abc123, live hash zh-cn_a86b1ab05aa7d wasm old456/);
  assert.throws(() => assertPagefindEntryMatches(expected, stale), /expected hash zh-cn_d45d35214ec84 wasm abc123, live hash zh-cn_a86b1ab05aa7d wasm old456/);
});

test('waitForPublishedRelease retries a 200 JSON body served as HTML until the JSON content type arrives', async () => {
  const expected = { siteCommit: 'a'.repeat(40), contentCommit: 'b'.repeat(40) };
  let generation = 0;
  const fetchImpl = async () => {
    generation += 1;
    if (generation < 3) {
      return new Response(JSON.stringify(expected), { status: 200, headers: { 'content-type': 'text/html' } });
    }
    return json(expected);
  };
  assert.deepEqual(await waitForPublishedRelease({
    origin: 'https://yindongliang.com', expected, fetchImpl, attempts: 4, delayMs: 0, sleep: async () => {},
  }), expected);
  assert.equal(generation, 3);
});

test('caseVariantDirectoryConflicts reports route directories that differ only in case', () => {
  // The 2026-11 regression: two Cloudflare articles declared directory-cased URLs
  // while their section page used the flat lowercase form, so `/docs/Cloudflare/Workers/`
  // and `/docs/Cloudflare/workers/` folded into one directory on a case-insensitive host.
  const sections = ['/docs/Cloudflare/workers/', '/docs/Cloudflare/ai-agents/', '/docs/ai/skills/'];
  const articles = ['/docs/Cloudflare/Workers/capnweb-rpc/', '/docs/Cloudflare/AI-Agents/cloudflare-agents-sdk-guide/'];
  // Only the directories collide: each article keeps a single spelling of its own path.
  assert.deepEqual(caseVariantDirectoryConflicts([...sections, ...articles]), [
    ['docs/Cloudflare/Workers', 'docs/Cloudflare/workers'],
    ['docs/Cloudflare/AI-Agents', 'docs/Cloudflare/ai-agents'],
  ]);
  assert.deepEqual(caseVariantDirectoryConflicts(['/docs/A/B/', '/docs/a/b/']), [
    ['docs/A', 'docs/a'], ['docs/A/B', 'docs/a/b'],
  ]);
  assert.deepEqual(caseVariantDirectoryConflicts(['/docs/Cloudflare/capnweb-rpc/', '/docs/Cloudflare/workers/', '/docs/AI/Skills/cloudflare-security-audit-skill/']), []);
  assert.deepEqual(caseVariantDirectoryConflicts(['/docs/AI/Skills/', '/docs/AI/Skills/skills-overview/']), []);
  assert.deepEqual(caseVariantDirectoryConflicts([]), []);
});

test('preview allows references to PVUV but rejects loading the tracker', () => {
  const meta = '<meta name="robots" content="noindex,nofollow">';
  const url = 'https://www.pvuv.ai/f.js';
  assertHtmlIndexing(meta + `<a href="${url}">Source</a>`, 'preview', '/docs/');
  assert.throws(() => assertHtmlIndexing(meta + `<script defer src="${url}"></script>`, 'preview', '/docs/'), /Preview analytics/);
});
