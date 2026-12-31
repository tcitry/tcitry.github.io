// Real workerd integration tests for the merged single-Worker entry (worker/unified.ts).
// Verifies static routing, auth/security gates, full in-process business flows
// (with zero BACKEND binding and stale PUBLIC_CONVEX_URL ignored), IndexNow via
// ASSETS with zero loopback, queue pause semantics, ChatSession DO persistence
// across eviction, transitional dual-Worker compatibility, and log privacy.
import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildBackendConfig, createLocalRegistry } from '../scripts/cloudflare-environment.mjs';
import { openEmailToken } from '../worker/lib/email-token.ts';
import { tokens } from './fixtures/cloudflare-session.mjs';
import { installModel, waitTurns } from './fixtures/chat-workerd.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const generated = join(root, '.generated');
const origin = 'https://yindongliang.com';
const pathname = '/docs/Linux/Golang/00-overview/';
const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
const sha256 = text => createHash('sha256').update(text).digest('hex');

test('unified single Worker serves static, auth, business, DO chat, queue, IndexNow via ASSETS, and transitional gateway compatibility', async () => {
  await mkdir(generated, { recursive: true });
  const dir = await mkdtemp(join(generated, 'unified-worker-'));
  const prevEnv = {
    WRANGLER_SEND_METRICS: process.env.WRANGLER_SEND_METRICS,
    CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: process.env.CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV,
    WRANGLER_LOG_PATH: process.env.WRANGLER_LOG_PATH,
  };
  Object.assign(process.env, {
    WRANGLER_SEND_METRICS: 'false',
    CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: 'false',
    WRANGLER_LOG_PATH: join(dir, 'wrangler.log'),
  });

  let harness;
  let caught;
  try {
    const registry = createLocalRegistry();
    const { clerkIssuer: issuer, worker: unifiedName } = registry.production;
    const auth = tokens(issuer, origin);
    const emailKey = randomBytes(32).toString('hex');
    const indexNowSecret = randomBytes(32).toString('hex');
    const proofKey = 'a'.repeat(32);
    const releaseMarker = JSON.stringify({
      version: 1,
      routeHistoryVersion: 1,
      backend: 'cloudflare',
      environment: 'production',
      siteCommit: '1'.repeat(40),
      contentCommit: '2'.repeat(40),
      corpusHash: '3'.repeat(64),
    });
    const baselinePages = JSON.stringify([['/', 'a'.repeat(64)]]);
    const samePages = baselinePages;

    const assetsDir = join(dir, 'assets');
    await mkdir(join(assetsDir, 'email/unsubscribe'), { recursive: true });
    await mkdir(join(assetsDir, '404'), { recursive: true });
    await writeFile(join(assetsDir, 'index.html'), '<!doctype html><title>Home</title><h1>LYon</h1>');
    await writeFile(join(assetsDir, 'index.md'), '# LYon\n');
    await writeFile(join(assetsDir, '404/index.html'), '<!doctype html><title>404</title>页面未找到');
    await writeFile(join(assetsDir, 'email/unsubscribe/index.html'), '<!doctype html><title>Unsubscribe</title>退订设置');
    await writeFile(join(assetsDir, 'blog-release.json'), releaseMarker);
    await writeFile(join(assetsDir, 'indexnow-pages.json'), samePages);
    await writeFile(join(assetsDir, 'route-redirects.json'), JSON.stringify({ '/old-link': '/' }));
    await writeFile(join(assetsDir, 'route-retirements.json'), JSON.stringify({ '/retired/': 410 }));

    // Unified Worker wrapper: intercepts only external IndexNow/A7S and mocks
    // AI model while forwarding real handleSiteRequest + handleBackendFetch +
    // ChatSession + RealtimeRoom + ASSETS with NO BACKEND binding.
    const unifiedEntry = join(dir, 'unified-entry.ts');
    await writeFile(unifiedEntry, `
      import redirects from './assets/route-redirects.json';
      import retirements from './assets/route-retirements.json';
      import { handleBackendFetch, handleBackendQueue, handleBackendScheduled } from '../../worker/lib/backend-handler';
      import { handleSiteRequest } from '../../worker/lib/site-router';
      export { ChatSession } from '../../worker/chat/session';
      export { RealtimeRoom } from '../../worker/lib/bookmark-room';
      (${installModel.toString()})();
      const realFetch = globalThis.fetch;
      globalThis.fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input.url;
        if (url.startsWith('https://yindongliang.com/')) {
          throw new Error('UNEXPECTED_LOOPBACK_FETCH: ' + url);
        }
        return realFetch(input, init);
      };
      export default {
        async fetch(request, env, ctx) {
          if (new URL(request.url).pathname === '/__test-queue-pause') {
            let retries = 0;
            const body = await request.json();
            await handleBackendQueue({ messages: [{ body, ack() {}, retry() { retries++; } }], retryAll() { retries++; } }, env);
            return Response.json({ retries });
          }
          return handleSiteRequest(request, env, ctx, {
            redirects,
            retirements,
            unified: true,
            invokeBackend: handleBackendFetch,
          });
        },
        queue: handleBackendQueue,
        scheduled: handleBackendScheduled,
      };
    `, { flag: 'wx', mode: 0o600 });

    // Transitional legacy gateway Worker (worker/index.ts) bound to the unified Worker via BACKEND.
    const gatewayName = 'legacy-gateway-fixture';
    const gatewayEntry = join(dir, 'gateway-entry.ts');
    await writeFile(gatewayEntry, `
      import redirects from './assets/route-redirects.json';
      import retirements from './assets/route-retirements.json';
      import { handleSiteRequest } from '../../worker/lib/site-router';
      export default {
        fetch(request, env, ctx) {
          return handleSiteRequest(request, env, ctx, { redirects, retirements, unified: false });
        },
      };
    `, { flag: 'wx', mode: 0o600 });

    const unifiedConfig = buildBackendConfig('production', registry);
    unifiedConfig.main = './unified-entry.ts';
    unifiedConfig.d1_databases[0].migrations_dir = join(root, 'migrations');
    unifiedConfig.assets = {
      binding: 'ASSETS',
      directory: './assets',
      run_worker_first: ['/api/*', '/*.md', '/_a7s/*', '/404/', '/email/unsubscribe', '/email/unsubscribe/', '/indexnow/release'],
      html_handling: 'force-trailing-slash',
    };
    Object.assign(unifiedConfig.vars, {
      APP_ENV: 'production',
      SITE_ORIGIN: origin,
      BLOG_BACKEND: 'cloudflare',
      BLOG_STAGE: 'production',
      BLOG_SITE_ORIGIN: origin,
      // Deliberately inject stale Convex URL to prove unified mode never falls back to it.
      PUBLIC_CONVEX_URL: 'https://stale-old.convex.cloud',
      BACKEND_READS_ENABLED: 'true',
      BACKEND_WRITES_ENABLED: 'true',
      SIDE_EFFECTS_ENABLED: 'true',
      CLOUDFLARE_EMAIL_ENABLED: 'false',
      CHAT_TARGET: 'cloudflare',
      EMAIL_TARGET: 'cloudflare',
      INDEXNOW_TARGET: 'cloudflare',
      INDEXNOW_RELEASE_SECRET: indexNowSecret,
      CLERK_JWT_KEY: auth.key,
      CLERK_PRO_PLAN_SLUG: 'pro',
      CONSULTATION_ADMIN_TOKEN_IDENTIFIER: issuer + '|author',
      EMAIL_TOKEN_KEY: emailKey,
      CLOUDFLARE_ACCOUNT_ID: 'f'.repeat(32),
      CLOUDFLARE_API_TOKEN: 'synthetic-token-value-do-not-log',
      AI_SEARCH_PUBLIC_URL: 'https://fixture.search.ai.cloudflare.com/search',
    });

    const gatewayConfig = {
      name: gatewayName,
      main: './gateway-entry.ts',
      compatibility_date: '2026-09-07',
      workers_dev: false,
      preview_urls: false,
      send_metrics: false,
      services: [{ binding: 'BACKEND', service: unifiedName }],
      assets: {
        binding: 'ASSETS',
        directory: './assets',
        run_worker_first: ['/api/*', '/*.md', '/_a7s/*', '/404/', '/email/unsubscribe', '/email/unsubscribe/', '/indexnow/release'],
        html_handling: 'force-trailing-slash',
      },
      vars: {
        BLOG_BACKEND: 'cloudflare',
        BLOG_STAGE: 'production',
        BLOG_SITE_ORIGIN: origin,
      },
    };

    const unifiedConfigPath = join(dir, 'unified.json');
    const gatewayConfigPath = join(dir, 'gateway.json');
    await writeFile(unifiedConfigPath, JSON.stringify(unifiedConfig), { flag: 'wx', mode: 0o600 });
    await writeFile(gatewayConfigPath, JSON.stringify(gatewayConfig), { flag: 'wx', mode: 0o600 });

    const { createTestHarness } = await import('wrangler');
    harness = createTestHarness({
      root: dir,
      workers: [{ configPath: unifiedConfigPath }, { configPath: gatewayConfigPath }],
    });
    await harness.listen();

    const unified = () => harness.getWorker(unifiedName);
    const gateway = () => harness.getWorker(gatewayName);
    await unified().applyD1Migrations('DB');
    const { DB } = await unified().getEnv();
    await DB.prepare("INSERT INTO backend_environment VALUES (1, 'production')").run();
    await DB.prepare("INSERT INTO social_runtime VALUES (1, 'production')").run();
    await DB.prepare("INSERT INTO email_runtime VALUES (1, 'active', 1)").run();
    await DB.prepare("INSERT INTO index_now VALUES ('fixture', 1.5, ?, ?, ?, '', 0, 'baseline', 0, 100)")
      .bind('yindongliang.com', proofKey, baselinePages).run();
    for (const sub of ['memberA', 'memberB', 'author']) {
      await DB.prepare("INSERT INTO identity_map VALUES (?, ?, ?, 'import', 0)")
        .bind(issuer, sub, issuer + '|' + sub).run();
    }

    const tokenFor = (user = 'memberA', overrides = {}) => auth.sign({
      sub: user,
      sid: 'sid-' + user,
      aud: 'blog-api-production',
      preferred_username: user,
      email: user + '@example.invalid',
      email_verified: true,
      pla: 'u:pro',
      ...overrides,
    });
    const fetchUnified = (path, init = {}) => unified().fetch(origin + path, init);
    const api = async (path, body, { user = 'memberA', status = 200, target = fetchUnified, headers = {}, tokenOverrides = {} } = {}) => {
      const token = user ? tokenFor(user, tokenOverrides) : null;
      const res = await target(path, {
        method: body === undefined ? 'GET' : 'POST',
        body: body === undefined ? undefined : JSON.stringify(body),
        headers: {
          origin,
          ...(token ? { authorization: 'Bearer ' + token } : {}),
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...headers,
        },
      });
      assert.equal(res.status, status, `${path} expected ${status}, got ${res.status}`);
      const text = await res.text();
      return { res, data: text && /json/.test(res.headers.get('content-type') ?? '') ? JSON.parse(text) : text };
    };

    // 1. Static routing, redirects, retirements, custom 404, crawler rewrite, retired APIs & /agents/* block
    const home = await fetchUnified('/');
    assert.equal(home.status, 200);
    assert.match(home.headers.get('link') ?? '', /context7/i);
    assert.equal((await fetchUnified('/index.md')).status, 200);
    const redir = await fetchUnified('/old-link', { redirect: 'manual' });
    assert.equal(redir.status, 301);
    assert.equal((await fetchUnified('/retired/')).status, 410);
    const notFound = await fetchUnified('/no-such-page/');
    assert.equal(notFound.status, 404);
    assert.match(await notFound.text(), /页面未找到/);
    const crawler = await fetchUnified('/_a7s/', { headers: { 'user-agent': 'GPTBot' } });
    assert.equal(crawler.status, 200);
    assert.equal(crawler.headers.get('x-blog-route'), 'crawler');
    for (const blocked of ['/_a7s/api/v1/health', '/api/chat', '/api/internal/retrieve', '/agents/chat-session/test']) {
      assert.equal((await fetchUnified(blocked)).status, 404, blocked);
    }

    // 2. Health, auth, origin & negative security checks
    const health = await fetchUnified('/api/v1/health');
    assert.equal(health.status, 200);
    assert.equal(health.headers.get('x-backend-compat'), 'prod-v2');
    await api('/api/v1/me/membership', undefined, { user: null, status: 401 });
    await api('/api/v1/me/membership', undefined, { status: 401, tokenOverrides: { aud: 'wrong-aud' } });
    await api('/api/v1/me/membership', undefined, { status: 401, tokenOverrides: { exp: Math.floor(Date.now() / 1000) - 60 } });
    assert.equal((await fetchUnified('/api/v1/bookmarks/list', {
      method: 'POST',
      headers: { origin: 'https://evil.invalid', 'content-type': 'application/json' },
      body: '{}',
    })).status, 404);
    assert.equal((await fetchUnified('/api/v1/bookmarks/list', {
      method: 'POST',
      headers: { origin, 'sec-fetch-site': 'cross-site', 'content-type': 'application/json' },
      body: '{}',
    })).status, 404);
    assert.equal((await unified().fetch('https://wrong.invalid/api/v1/health')).status, 404);

    // 3. In-process business flows (bookmarks, reader, comments, consultations, attachments, email)
    const bmReq = { pathname, title: 'Unified Guide', bookmarked: true, requestId: randomUUID() };
    await api('/api/v1/bookmarks/set', bmReq);
    await api('/api/v1/bookmarks/set', bmReq); // idempotent replay
    assert.equal((await api('/api/v1/bookmarks/get', { pathname })).data.bookmarked, true);
    assert.equal((await api('/api/v1/bookmarks/get', { pathname }, { user: 'memberB' })).data.bookmarked, false);

    await api('/api/v1/reader/setReadingMark', { pathname, title: 'Unified Guide', status: 'studied', requestId: randomUUID() });
    assert.equal((await api('/api/v1/reader/getReadingMark', { pathname })).data.status, 'studied');
    assert.equal((await api('/api/v1/reader/getReadingMark', { pathname }, { user: 'memberB' })).data.status, null);

    const added = await api('/api/v1/social/comments.add', { pathname, body: 'Hello single worker', requestId: randomUUID() });
    assert.ok(added.data);
    assert.equal((await api('/api/v1/social/comments.getSummary', { pathname }, { user: null })).data.commentCount, 1);
    await api('/api/v1/social/comments.setLike', { pathname, liked: true, requestId: randomUUID() });

    const up = await fetchUnified('/api/v1/attachments/consultation', {
      method: 'POST',
      body: gif,
      headers: {
        origin,
        authorization: 'Bearer ' + tokenFor('memberA'),
        'content-type': 'image/gif',
        'x-request-id': randomUUID(),
      },
    });
    assert.equal(up.status, 201);
    const { imageId } = await up.json();
    assert.equal((await fetchUnified('/api/v1/attachments/consultation/' + imageId, {
      headers: { origin, authorization: 'Bearer ' + tokenFor('memberA') },
    })).status, 200);
    assert.equal((await fetchUnified('/api/v1/attachments/consultation/' + imageId, {
      headers: { origin, authorization: 'Bearer ' + tokenFor('memberB') },
    })).status, 404);

    const threadId = (await api('/api/v1/social/consultations.start', {
      title: 'Need help', content: 'Private question', requestId: randomUUID(), imageIds: [imageId],
    })).data;
    assert.ok(threadId);
    await api('/api/v1/social/consultations.listInbox', { paginationOpts: { cursor: null, numItems: 10 } }, { user: 'memberB', status: 403 });
    await api('/api/v1/social/consultations.reply', { threadId, content: 'Author reply', requestId: randomUUID() }, { user: 'author' });

    // Email prefs + unsubscribe GET/POST
    await api('/api/v1/email/updateMine', { enabled: true, commentReply: true, newComment: false });
    const prefRow = await DB.prepare('SELECT unsubscribe_token FROM email_preferences WHERE owner=?')
      .bind(issuer + '|memberA').first();
    const unsubToken = await openEmailToken({ EMAIL_TOKEN_KEY: emailKey }, issuer + '|memberA', prefRow.unsubscribe_token);
    const unsubPage = await fetchUnified('/email/unsubscribe/?token=' + encodeURIComponent(unsubToken));
    assert.equal(unsubPage.status, 200);
    assert.match(unsubPage.headers.get('content-security-policy') ?? '', /connect-src 'self'$/);
    assert.match(unsubPage.headers.get('cache-control') ?? '', /private.*no-store/);
    const oneClick = await fetchUnified('/email/unsubscribe?token=' + encodeURIComponent(unsubToken) + '&category=commentReply', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'List-Unsubscribe=One-Click',
    });
    assert.equal(oneClick.status, 204);
    assert.equal((await api('/api/v1/email/getMine', {})).data.commentReply, false);
    assert.equal((await fetchUnified('/email/unsubscribe?token=' + encodeURIComponent(unsubToken) + '&category=unknown', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'List-Unsubscribe=One-Click',
    })).status, 400);
    assert.equal((await fetchUnified('/email/unsubscribe?token=invalid-token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'List-Unsubscribe=One-Click',
    })).status, 404);

    // 4. Cloudflare Agents SDK ChatSession DO create -> send -> evict -> follow-up -> delete
    const convId = (await api('/api/v1/assistant/createConversation', { requestId: randomUUID() })).data;
    assert.ok(convId);
    await api('/api/v1/assistant/sendMessage', { conversationId: convId, prompt: 'First question', requestId: randomUUID() });
    const firstTurn = await waitTurns((a, b, s = 200) => api('/api/v1/assistant/' + a, b, { status: s }).then(r => r.data), convId, 'completed');
    assert.equal(firstTurn.answer, '可见回答0完成');
    await unified().evictDurableObject('CHAT', { name: convId });
    await api('/api/v1/assistant/sendMessage', { conversationId: convId, prompt: 'Follow-up after evict', requestId: randomUUID() });
    let turns = [];
    for (let i = 0; i < 160; i++) {
      turns = (await api('/api/v1/assistant/listThreadMessages', { conversationId: convId, limit: 20 })).data.page;
      if (turns.length === 2 && turns.every(t => t.status === 'completed')) break;
      await new Promise(resolve => setTimeout(resolve, 75));
    }
    assert.equal(turns.length, 2);
    assert.ok(turns.every(t => t.status === 'completed' && t.answer));
    await api('/api/v1/assistant/deleteConversation', { conversationId: convId });
    await api('/api/v1/assistant/getConversation', { conversationId: convId }, { status: 404 });

    // 5. Scheduled handler works cleanly in unified mode
    assert.equal((await unified().scheduled({ cron: '*/5 * * * *' })).outcome, 'ok');

    // 6. IndexNow via ASSETS (zero loopback fetch!)
    for (const method of ['GET', 'HEAD']) {
      const proofRes = await fetchUnified('/indexnow-' + proofKey + '.txt', { method });
      assert.equal(proofRes.status, 200);
      assert.equal(await proofRes.text(), method === 'GET' ? proofKey : '');
    }
    const signedHeader = [Date.now(), sha256(releaseMarker), sha256(samePages)].join(':');
    const sig = createHmac('sha256', indexNowSecret).update(signedHeader).digest('hex');
    const hookRes = await fetchUnified('/indexnow/release', {
      method: 'POST',
      headers: { 'x-indexnow-release': signedHeader, 'x-indexnow-signature': sig },
    });
    assert.equal(hookRes.status, 200);
    assert.match(await hookRes.text(), /^IndexNow: unchanged, 0 changed URLs, 1 public pages$/);
    assert.equal((await fetchUnified('/indexnow/release', {
      method: 'POST',
      headers: { 'x-indexnow-release': signedHeader, 'x-indexnow-signature': '0'.repeat(64) },
    })).status, 403);
    assert.equal((await fetchUnified('/indexnow/release', {
      method: 'POST',
      body: 'bad',
      headers: { 'x-indexnow-release': signedHeader, 'x-indexnow-signature': sig },
    })).status, 404);

    // 7. Transitional dual-Worker compatibility (legacy worker/index.ts -> BACKEND -> unified)
    const fetchGateway = (path, init = {}) => gateway().fetch(origin + path, init);
    assert.equal((await fetchGateway('/api/v1/health')).status, 200);
    await api('/api/v1/bookmarks/set', { pathname, title: 'Via Gateway', bookmarked: true, requestId: randomUUID() }, { target: fetchGateway });
    assert.equal((await api('/api/v1/social/comments.getSummary', { pathname }, { user: null, target: fetchGateway })).data.commentCount, 1);
    assert.equal((await fetchGateway('/indexnow-' + proofKey + '.txt')).status, 200);
    assert.equal((await fetchGateway('/indexnow/release', {
      method: 'POST',
      headers: { 'x-indexnow-release': signedHeader, 'x-indexnow-signature': sig },
    })).status, 200);
    assert.equal((await fetchGateway('/email/unsubscribe?token=' + encodeURIComponent(unsubToken) + '&category=commentReply', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'List-Unsubscribe=One-Click',
    })).status, 204);

    // 8. Queue pause safety: email_runtime='frozen' retries messages without marking outbox 'skipped'
    const outboxId = 'freeze-test-' + randomUUID();
    await DB.prepare("UPDATE email_runtime SET mode='frozen' WHERE id=1").run();
    await DB.prepare(`INSERT INTO outbox(id, event_key, kind, resource_id, revision, not_before, created_at, updated_at, status, generation, dispatch_attempts, delivery_attempts, next_at)
      VALUES (?, ?, 'comment-reply', ?, 'reply-v1:1', 0, 1, 1, 'ready', 1, 0, 0, 0)`)
      .bind(outboxId, 'comment-reply:' + outboxId, outboxId).run();
    const queueRes = await fetchUnified('/__test-queue-pause', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: outboxId, generation: 1 }),
    });
    assert.equal(queueRes.status, 200);
    assert.equal((await queueRes.json()).retries, 1);
    assert.equal(await DB.prepare('SELECT status FROM outbox WHERE id=?').bind(outboxId).first('status'), 'ready');

    // 9. Log privacy: no Bearer tokens, secrets, or unsubscribe tokens in logs
    const logs = JSON.stringify(harness.getLogs());
    assert.ok(!logs.includes('Bearer '), 'Bearer token leaked to logs');
    assert.ok(!logs.includes(unsubToken), 'Unsubscribe token leaked to logs');
    assert.ok(!logs.includes(indexNowSecret), 'IndexNow secret leaked to logs');
    assert.ok(!logs.includes('synthetic-token-value-do-not-log'), 'API token leaked to logs');
  } catch (err) {
    caught = err;
    throw err;
  } finally {
    await harness?.close();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(rmErr => {
      if (!caught) throw rmErr;
    });
  }
});

function apiWith(api) {
  return async (route, body, opts) => {
    const res = await api('/api/v1/' + route, body, opts);
    return res.data;
  };
}
