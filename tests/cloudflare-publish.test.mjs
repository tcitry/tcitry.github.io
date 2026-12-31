import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { assetHashes } from '../scripts/release-manifest.mjs';
import { readProductionReaderConfig, readPreviewReaderConfig, mapPreviewReaderSources } from '../scripts/reader-config.mjs';

const execute = promisify(execFile);
const env = {
  BLOG_BACKEND: 'cloudflare', WORKERS_CI: '1',
  BLOG_BACKEND_WORKER: 'blog-backend-production', PREVIEW_BLOG_BACKEND_WORKER: 'blog-backend-preview',
  BLOG_BACKEND_D1_ID: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', PREVIEW_BLOG_BACKEND_D1_ID: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
  CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32), PREVIEW_CLOUDFLARE_ACCOUNT_ID: 'b'.repeat(32),
  CLOUDFLARE_API_TOKEN: 'fixture-production-token', PREVIEW_CLOUDFLARE_API_TOKEN: 'fixture-preview-token',
  PREVIEW_WORKERS_SUBDOMAIN: 'fixture',
  PUBLIC_CLERK_PUBLISHABLE_KEY: 'pk_live_' + Buffer.from('clerk.fixture.com$').toString('base64'),
  PREVIEW_PUBLIC_CLERK_PUBLISHABLE_KEY: 'pk_test_' + Buffer.from('fixture.clerk.accounts.dev$').toString('base64'),
  AI_SEARCH_PUBLIC_URL: 'https://live.search.ai.cloudflare.com/search',
  PREVIEW_AI_SEARCH_PUBLIC_URL: 'https://preview.search.ai.cloudflare.com/search',
  INDEXNOW_RELEASE_SECRET: 'c'.repeat(64), CONVEX_DEPLOY_KEY: 'ambient-deploy-key',
  CLERK_SECRET_KEY: 'ambient-clerk-secret', BLOG_READ_TOKEN: 'ambient-content-token',
};

// One isolated Node process runs each real deploy entry point. Intercept all
// subprocesses (including git) and fetch before importing the release code.
function intercept() {
  const { appendFileSync, readFileSync, writeFileSync } = process.getBuiltinModule('node:fs');
  const child = process.getBuiltinModule('node:child_process');
  child.execFile = () => { throw new Error('Unexpected child process'); };
  process.getBuiltinModule('node:module').syncBuiltinESMExports();
  const { promisify } = process.getBuiltinModule('node:util');
  const record = (step, fields = {}) => {
    appendFileSync('events', JSON.stringify({ step, ...fields }) + '\n');
    if (process.env.FAIL === step) {
      throw Object.assign(new Error('fixture failure'), { stderr: 'private-wrangler-output' });
    }
    if (process.env.TAMPER === step) writeFileSync('dist/indexnow-pages.json', 'tampered');
  };
  globalThis.record = record;
  child.execFile[promisify.custom] = async (cmd, args, opts) => {
    if (cmd === 'git') return { stdout: args.includes('rev-parse') ? 'd'.repeat(40) : '' };
    const config = args.includes('--config') ? JSON.parse(readFileSync(args[args.indexOf('--config') + 1])) : undefined;
    const step = args[0].includes('wrangler') ? args[1] :
      args[0].endsWith('sync-ai-search.mjs') ? args[1] : args[0];
    record(step, { args, config, env: opts.env });
    return { stdout: '', stderr: '' };
  };
  globalThis.fetch = async (url, { method, redirect, headers, body }) => {
    record('hook', { url, method, redirect, headers, body });
    return new Response('IndexNow: HTTP 202 (key validation pending), 1 changed URLs, 2 public pages');
  };
}

async function fixture(t, preview = false) {
  const root = await mkdtemp(join(tmpdir(), 'cf-publish-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = (name, data) => writeFile(join(root, name), typeof data === 'string' ? data : JSON.stringify(data));
  for (const dir of ['scripts/lib', 'src/lib', 'dist', '.generated', 'node_modules']) {
    await mkdir(join(root, dir), { recursive: true });
  }
  for (const file of ['scripts/deploy-verified.mjs', 'scripts/deploy-preview.mjs', 'scripts/lib/cloudflare-publish.mjs',
    'scripts/reader-config.mjs', 'scripts/release-manifest.mjs', 'scripts/setup-cloudflare.mjs',
    'scripts/ci-branch.mjs', 'src/lib/public-ai-search-url.mjs']) {
    await copyFile(new URL('../' + file, import.meta.url), join(root, file));
  }
  await write('mock.mjs', '(' + intercept.toString() + ')();');
  await write('scripts/theme-package.mjs', 'export const root = ".", runNpm = null, themeRelease = async () => ({});');
  await write('scripts/production-release-guard.mjs',
    'export const resolveWorkersProductionDeploy = () => ({action:"deploy"}), publishedReleaseSupersedes = () => null;');
  await write('scripts/route-lifecycle.mjs', 'export const assertPublishedHistoryRetained = () => record("history");');
  await write('scripts/lib/cloudflare-target.mjs', `
export const assertCloudflareTarget = (target,env) => {
  record("target",{target,env});
  if (process.env.OMIT_LIVE_SETTINGS) return undefined;
  if (target.topology !== 'unified') return undefined;
  return {
    compatibilityDate: '2026-09-07',
    compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public'],
    observability: { redact_query_string: true, logs: { invocation_logs: false }, traces: { enabled: false } },
    plainVars: {
      APP_ENV: target.stage,
      SITE_ORIGIN: target.origin,
      CLERK_FRONTEND_API_URL: target.issuer,
      CLERK_JWT_AUDIENCE: target.stage === 'production' ? 'blog-api-production' : 'blog-api-preview',
      CLERK_PRO_PLAN_SLUG: 'pro_user',
      AI_SEARCH_PUBLIC_URL: target.aiSearchUrl,
      BACKEND_READS_ENABLED: 'true',
      BACKEND_WRITES_ENABLED: 'true',
      SIDE_EFFECTS_ENABLED: String(target.stage === 'production'),
      CLOUDFLARE_EMAIL_ENABLED: 'false',
      ...(target.stage === 'production' ? { CHAT_TARGET: 'cloudflare', EMAIL_TARGET: 'cloudflare', INDEXNOW_TARGET: 'cloudflare' } : {}),
    },
    secretNames: ['CLERK_JWT_KEY', 'CLOUDFLARE_API_TOKEN', 'CONSULTATION_ADMIN_TOKEN_IDENTIFIER', 'EMAIL_TOKEN_KEY', 'INDEXNOW_RELEASE_SECRET'],
    customDomainOwner: process.env.DOMAIN_OWNER || 'tcitry-blog',
  };
};`);
  await write('scripts/lib/ai-search-corpus.mjs', 'export const assertCorpusRelease = () => ({seal:{version:1,corpusHash:"f".repeat(64)},manifest:{corpusHash:"f".repeat(64)}});');
  await write('scripts/lib/ai-search-published.mjs', 'export const assertPublishedCorpus = () => record("published");');
  await write('node_modules/.package-lock.json', { packages: { 'node_modules/wrangler': {}, 'node_modules/astro': {} } });
  const config = JSON.stringify({
    name: 'tcitry-blog', main: 'worker/index.ts', account_id: env.CLOUDFLARE_ACCOUNT_ID,
    routes: [{ pattern: 'yindongliang.com', custom_domain: true }],
    ai_search: [{ binding: 'BLOG_SEARCH' }], assets: { run_worker_first: ['/api/*'] },
  });
  await write('wrangler.jsonc', config);
  await write('dist/blog-release.json', { version: 1 });
  await write('dist/indexnow-pages.json', { pages: [] });
  const reader = preview ? readPreviewReaderConfig(mapPreviewReaderSources(env)) : readProductionReaderConfig(env);
  const branch = preview ? 'feature/new' : 'main';
  const assets = await assetHashes(join(root, 'dist'));
  const manifest = {
    version: preview ? 1 : 3, environment: preview ? 'preview' : 'production', branch, reader, assets,
    wranglerHash: createHash('sha256').update(config).digest('hex'),
    siteCommit: 'd'.repeat(40), contentCommit: 'e'.repeat(40), aiSearch: { version: 1, corpusHash: 'f'.repeat(64) },
  };
  await write('.generated/reader-build.json', reader);
  await write(preview ? '.generated/preview-build.json' : '.generated/release.json', manifest);
  return async (overrides = {}) => {
    await write('events', '');
    const entry = preview ? 'scripts/deploy-preview.mjs' : 'scripts/deploy-verified.mjs';
    const result = await execute(process.execPath, ['--import', './mock.mjs', entry], {
      cwd: root, env: { ...env, HOME: root, WORKERS_CI_BRANCH: branch, ...overrides },
    }).catch(error => error);
    const output = result.stdout + result.stderr;
    const events = (await readFile(join(root, 'events'), 'utf8')).split('\n').filter(Boolean).map(JSON.parse);
    const remaining = await readdir(join(root, '.generated'));
    assert.ok(!remaining.some(name => /wrangler-site|wrangler-unified|convex/.test(name)));
    for (const secret of [env.CLOUDFLARE_API_TOKEN, env.PREVIEW_CLOUDFLARE_API_TOKEN,
      env.INDEXNOW_RELEASE_SECRET, env.CLERK_SECRET_KEY, env.CONVEX_DEPLOY_KEY, env.BLOG_READ_TOKEN]) {
      assert.ok(!output.includes(secret));
    }
    for (const { env: child } of events) if (child) {
      assert.doesNotMatch(JSON.stringify(child), /CONVEX|CLERK|INDEXNOW|BLOG_READ_TOKEN|PREVIEW_/);
    }
    return { code: result.code ?? 0, output, events, steps: events.map(event => event.step), assets };
  };
}

test('Cloudflare production preflights and verifies sealed assets before versioned R2, signed IndexNow and article sync', async t => {
  const run = await fixture(t);
  const { code, output, steps, events, assets } = await run();
  assert.equal(code, 0, output);
  assert.deepEqual(steps, ['history', 'target', '--dry-run', 'history', 'deploy', 'scripts/verify-deployment.mjs',
    'scripts/verify-ai-search-deployment.mjs', 'published', 'r2', 'published', 'r2', 'published', 'hook', '--apply']);
  const { config } = events[4];
  assert.deepEqual(config.services, [{ binding: 'BACKEND', service: env.BLOG_BACKEND_WORKER }]);
  assert.equal(config.vars.BLOG_STAGE, 'production');
  assert.ok(config.assets.run_worker_first.includes('/indexnow/release'));
  for (const { step, env: child } of events) if (child) {
    assert.equal(child.CLOUDFLARE_API_TOKEN, step.startsWith('scripts/verify') ? undefined : env.CLOUDFLARE_API_TOKEN);
  }
  assert.ok(events[8].args.includes(env.BLOG_BACKEND_WORKER + '-references/versions/' + 'f'.repeat(64) + '.json'));
  assert.ok(events[10].args.includes(env.BLOG_BACKEND_WORKER + '-references/references.json'));
  const hook = events[12];
  assert.equal(hook.url, 'https://yindongliang.com/indexnow/release');
  assert.equal(hook.method, 'POST');
  assert.equal(hook.redirect, 'error');
  assert.equal(hook.body, undefined);
  const signed = hook.headers['x-indexnow-release'];
  assert.deepEqual(signed.split(':').slice(1), [assets['blog-release.json'], assets['indexnow-pages.json']]);
  assert.ok(Math.abs(Number(signed.split(':')[0]) - Date.now()) < 60_000);
  assert.equal(hook.headers['x-indexnow-signature'], createHmac('sha256', env.INDEXNOW_RELEASE_SECRET).update(signed).digest('hex'));
  assert.match(output, /IndexNow: HTTP 202/);
});

test('Cloudflare preview uploads only an isolated version and checks the exact alias without credentials', async t => {
  const run = await fixture(t, true);
  const { code, output, steps, events: [check, upload, verify] } = await run();
  assert.equal(code, 0, output);
  assert.deepEqual(steps, ['target', 'versions', 'scripts/verify-deployment.mjs']);
  const shared = await (await fixture(t,true))({AI_SEARCH_PUBLIC_URL:env.PREVIEW_AI_SEARCH_PUBLIC_URL});
  assert.equal(shared.code,0);
  assert.deepEqual(shared.steps,steps);
  const origin = 'https://feature-new-tcitry-blog-preview.fixture.workers.dev';
  assert.equal(check.target.origin, origin);
  assert.equal(check.target.databaseId, env.PREVIEW_BLOG_BACKEND_D1_ID);
  assert.equal(check.target.aiSearchUrl, env.PREVIEW_AI_SEARCH_PUBLIC_URL);
  assert.equal(check.env.CLOUDFLARE_API_TOKEN, env.PREVIEW_CLOUDFLARE_API_TOKEN);
  assert.equal(upload.env.CLOUDFLARE_API_TOKEN, env.PREVIEW_CLOUDFLARE_API_TOKEN);
  assert.deepEqual(upload.args.slice(1, 5), ['versions', 'upload', '--preview-alias', 'feature-new']);
  assert.equal(upload.config.account_id, env.PREVIEW_CLOUDFLARE_ACCOUNT_ID);
  assert.equal(upload.config.vars.PUBLIC_CLERK_PUBLISHABLE_KEY, env.PREVIEW_PUBLIC_CLERK_PUBLISHABLE_KEY);
  assert.deepEqual(upload.config.services, [{ binding: 'BACKEND', service: env.PREVIEW_BLOG_BACKEND_WORKER }]);
  assert.deepEqual(upload.config.routes, []);
  assert.equal(upload.config.ai_search, undefined);
  assert.equal(verify.env.CLOUDFLARE_API_TOKEN, undefined);
  assert.equal(verify.env.CLOUDFLARE_ACCOUNT_ID, undefined);
  assert.deepEqual(verify.args.slice(1), ['--env', 'preview', '--origin', origin]);
});

test('freeze skips publication and invalid configuration fails before an upload', async t => {
  const run = await fixture(t);
  const frozen = await run({ BLOG_PUBLISH_FROZEN: '1' });
  assert.equal(frozen.code, 0);
  assert.match(frozen.output, /frozen/);
  assert.deepEqual(frozen.steps, []);
  const invalid = await run({ BLOG_PUBLISH_FROZEN: 'yes' });
  assert.equal(invalid.code, 1);
  assert.deepEqual(invalid.steps, []);
  const missing = await run({ INDEXNOW_RELEASE_SECRET: '' });
  assert.equal(missing.code, 1);
  assert.ok(!missing.steps.includes('deploy'));
  const preview = await fixture(t, true);
  for (const overrides of [{ PREVIEW_BLOG_BACKEND_D1_ID: env.BLOG_BACKEND_D1_ID },
    { PREVIEW_CLOUDFLARE_API_TOKEN: env.CLOUDFLARE_API_TOKEN },
    { PREVIEW_CLOUDFLARE_API_TOKEN: '' }, { WORKERS_CI_BRANCH: 'feature/other' }]) {
    const result = await preview(overrides);
    assert.equal(result.code, 1);
    assert.deepEqual(result.steps, []);
  }
});

test('failed preflight, upload, verification or reference publication stops later actions', async t => {
  const run = await fixture(t);
  for (const step of ['target', '--dry-run', 'deploy', 'scripts/verify-deployment.mjs', 'scripts/verify-ai-search-deployment.mjs', 'r2']) {
    const { code, steps, output } = await run({ FAIL: step });
    assert.equal(code, 1, output);
    assert.equal(steps.at(-1), step);
    if (['deploy', 'r2'].includes(step)) assert.doesNotMatch(output, /private-wrangler-output/);
  }
  const retry = await run({ FAIL: 'hook' });
  assert.equal(retry.code, 0);
  assert.match(retry.output, /WARNING: IndexNow sync incomplete/);
  assert.equal(retry.steps.at(-1), '--apply');
});

test('both releases reject asset changes during preflight or upload before the next action', async t => {
  for (const preview of [false, true]) for (const step of ['target', preview ? 'versions' : 'deploy']) {
    const run = await fixture(t, preview);
    const { code, steps, output } = await run({ TAMPER: step });
    assert.equal(code, 1, output);
    assert.match(output, /assets changed/i);
    assert.ok(!steps.includes('scripts/verify-deployment.mjs'));
    if (step === 'target') assert.ok(!steps.includes(preview ? 'versions' : 'deploy'));
  }
});

test('unified production candidate mode uploads without service binding or touching live routing/references', async t => {
  const run = await fixture(t);
  const { code, output, steps, events } = await run({
    BLOG_WORKER_TOPOLOGY: 'unified',
    BLOG_UNIFIED_ROUTE_MODE: 'candidate',
  });
  assert.equal(code, 0, output);
  assert.deepEqual(steps, ['history', 'target', '--dry-run', 'history', 'deploy']);
  const { config } = events[4];
  assert.equal(config.name, env.BLOG_BACKEND_WORKER);
  assert.equal(config.main, '../worker/unified.ts');
  assert.equal(config.services, undefined);
  assert.deepEqual(config.routes, []);
  assert.equal(config.workers_dev, false);
  assert.equal(config.observability.logs.invocation_logs, false);
  assert.equal(config.observability.traces.enabled, false);
  assert.equal(config.observability.redact_query_string, true);
  assert.deepEqual(config.compatibility_flags, ['nodejs_compat', 'global_fetch_strictly_public']);
  assert.equal(config.vars.CHAT_TARGET, 'cloudflare');
  assert.equal(config.vars.CLERK_JWT_AUDIENCE, 'blog-api-production');
  assert.equal(config.vars.PUBLIC_CONVEX_URL, undefined);
  assert.equal(config.vars.CLOUDFLARE_API_TOKEN, undefined);
  assert.deepEqual(config.triggers.crons, ['*/5 * * * *']);
  assert.ok(config.ai_search);
  assert.match(output, /without modifying yindongliang\.com routing/);

  // upload-version is valid in candidate mode, invalid in custom-domain mode.
  const uploadOnly = await run({
    BLOG_WORKER_TOPOLOGY: 'unified',
    BLOG_UNIFIED_ROUTE_MODE: 'candidate',
    BLOG_UNIFIED_DEPLOY_ACTION: 'upload-version',
  });
  assert.equal(uploadOnly.code, 0, uploadOnly.output);
  assert.equal(uploadOnly.events[4].args[1], 'versions');
  assert.equal(uploadOnly.events[4].args[2], 'upload');
  const badUpload = await run({
    BLOG_WORKER_TOPOLOGY: 'unified',
    BLOG_UNIFIED_ROUTE_MODE: 'custom-domain',
    BLOG_UNIFIED_DEPLOY_ACTION: 'upload-version',
  });
  assert.equal(badUpload.code, 1);
});

test('unified production custom-domain mode keeps route, preserves vars and runs versioned R2 + IndexNow + sync', async t => {
  const run = await fixture(t);
  const { code, output, steps, events } = await run({
    BLOG_WORKER_TOPOLOGY: 'unified',
    BLOG_UNIFIED_ROUTE_MODE: 'custom-domain',
    BLOG_ALLOW_DOMAIN_TAKEOVER: '1',
  });
  assert.equal(code, 0, output);
  assert.deepEqual(steps, ['history', 'target', '--dry-run', 'history', 'deploy', 'scripts/verify-deployment.mjs',
    'scripts/verify-ai-search-deployment.mjs', 'published', 'r2', 'published', 'r2', 'published', 'hook', '--apply']);
  const { config } = events[4];
  assert.equal(config.name, env.BLOG_BACKEND_WORKER);
  assert.equal(config.services, undefined);
  assert.deepEqual(config.routes, [{ pattern: 'yindongliang.com', custom_domain: true }]);
  assert.ok(events[8].args.includes(env.BLOG_BACKEND_WORKER + '-references/versions/' + 'f'.repeat(64) + '.json'));
  assert.ok(events[10].args.includes(env.BLOG_BACKEND_WORKER + '-references/references.json'));

  // Missing liveSettings must fail closed.
  const noLive = await run({
    BLOG_WORKER_TOPOLOGY: 'unified',
    BLOG_UNIFIED_ROUTE_MODE: 'custom-domain',
    OMIT_LIVE_SETTINGS: '1',
  });
  assert.equal(noLive.code, 1);
  assert.ok(!noLive.steps.includes('deploy'));
});

test('unified preview supports isolated-worker and cloudflare-preview with branch locking and zero prod side effects', async t => {
  const run = await fixture(t, true);
  const iso = await run({
    BLOG_WORKER_TOPOLOGY: 'unified',
    PREVIEW_DEPLOY_STRATEGY: 'isolated-worker',
    PREVIEW_LOCK_BRANCH: 'feature/new',
  });
  assert.equal(iso.code, 0, iso.output);
  assert.deepEqual(iso.steps, ['target', 'deploy', 'scripts/verify-deployment.mjs']);
  assert.equal(iso.events[1].config.name, env.PREVIEW_BLOG_BACKEND_WORKER);
  assert.equal(iso.events[1].config.main, '../worker/unified.ts');
  assert.equal(iso.events[1].config.services, undefined);
  assert.equal(iso.events[1].config.ai_search, undefined);
  assert.equal(iso.events[1].config.triggers, undefined);
  assert.equal(iso.events[1].config.workers_dev, true);
  assert.equal(iso.events[0].target.origin, 'https://blog-backend-preview.fixture.workers.dev');

  // Locked to another branch must refuse before target preflight.
  const locked = await run({
    BLOG_WORKER_TOPOLOGY: 'unified',
    PREVIEW_DEPLOY_STRATEGY: 'isolated-worker',
    PREVIEW_LOCK_BRANCH: 'feature/other',
  });
  assert.equal(locked.code, 1);
  assert.deepEqual(locked.steps, []);

  // cloudflare-preview strategy invokes `wrangler preview` (not `versions upload --preview-alias`).
  const cfp = await run({
    BLOG_WORKER_TOPOLOGY: 'unified',
    PREVIEW_DEPLOY_STRATEGY: 'cloudflare-preview',
  });
  assert.equal(cfp.code, 0, cfp.output);
  assert.deepEqual(cfp.steps, ['target', 'preview', 'scripts/verify-deployment.mjs']);
  assert.deepEqual(cfp.events[1].args.slice(1, 7), ['preview', '--name', 'feature-new', '--ignore-base-config', '--worker-name', env.PREVIEW_BLOG_BACKEND_WORKER]);
  assert.equal(cfp.events[1].config.workers_dev, false);
  assert.equal(cfp.events[0].target.origin, 'https://feature-new-blog-backend-preview.fixture.workers.dev');
});
