import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
import { matchesSiteOrigin } from '../worker/lib/runtime-mode.ts';
import { assertCloudflareTarget } from '../scripts/lib/cloudflare-target.mjs';
import { buildBackendConfig, createLocalRegistry } from '../scripts/cloudflare-environment.mjs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const identityBundle = await build({
  absWorkingDir: repoRoot,
  entryPoints: ['worker/lib/identity.ts'],
  platform: 'node',
  format: 'esm',
  bundle: true,
  write: false,
});
const { authenticate } = await import(
  'data:text/javascript;base64,' + Buffer.from(identityBundle.outputFiles[0].contents).toString('base64')
);

test('matchesSiteOrigin enforces exact equality for production and dev', () => {
  assert.equal(matchesSiteOrigin('production', 'https://yindongliang.com', 'https://yindongliang.com'), true);
  assert.equal(matchesSiteOrigin('production', 'https://yindongliang.com', 'https://sub-yindongliang.com'), false);
  assert.equal(matchesSiteOrigin('production', 'https://tcitry-blog-backend-preview.fixture.workers.dev', 'https://branch-tcitry-blog-backend-preview.fixture.workers.dev'), false);
  assert.equal(matchesSiteOrigin('dev', 'https://tcitry-blog-backend-preview.fixture.workers.dev', 'https://branch-tcitry-blog-backend-preview.fixture.workers.dev'), false);
  assert.equal(matchesSiteOrigin('dev', 'https://localhost:43126', 'https://localhost:43126'), true);
});

test('matchesSiteOrigin allows matching branch aliases for canonical preview workers.dev origins only', () => {
  const base = 'https://tcitry-blog-backend-preview.fixture.workers.dev';
  assert.equal(matchesSiteOrigin('preview', base, base), true);
  assert.equal(matchesSiteOrigin('preview', base, 'https://feat-dev-3177-tcitry-blog-backend-preview.fixture.workers.dev'), true);
  assert.equal(matchesSiteOrigin('preview', 'https://preview.example.invalid', 'https://preview.example.invalid'), true);
  assert.equal(matchesSiteOrigin('preview', 'https://preview.example.invalid', 'https://a-preview.example.invalid'), false);
  for (const rejected of [
    'https://yindongliang.com',
    'https://feat-other-preview.fixture.workers.dev',
    'https://feat-tcitry-blog-backend-preview.other.workers.dev',
    'https://a.b-tcitry-blog-backend-preview.fixture.workers.dev',
    'https://1bad-tcitry-blog-backend-preview.fixture.workers.dev',
    'https://' + 'a'.repeat(40) + '-tcitry-blog-backend-preview.fixture.workers.dev',
    'https://feat-tcitry-blog-backend-preview.fixture.workers.dev:8443',
    'http://feat-tcitry-blog-backend-preview.fixture.workers.dev',
  ]) {
    assert.equal(matchesSiteOrigin('preview', base, rejected), false, rejected);
  }
});

function makeJwt(privateKey, payload) {
  const enc = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const body = `${enc({ alg: 'RS256', typ: 'JWT', cat: 'cl_B7d4PD111AAA' })}.${enc(payload)}`;
  const sig = sign('RSA-SHA256', Buffer.from(body), privateKey).toString('base64url');
  return `${body}.${sig}`;
}

test('authenticate accepts a valid preview branch alias JWT and rejects spoofed hosts or azp', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = publicKey.export({ type: 'spki', format: 'pem' });
  const issuer = 'https://fixture.clerk.accounts.dev';
  const baseOrigin = 'https://tcitry-blog-backend-preview.fixture.workers.dev';
  const aliasOrigin = 'https://feat-3177-tcitry-blog-backend-preview.fixture.workers.dev';
  const sub = 'user_preview_1';
  const owner = `${issuer}|${sub}`;
  const db = {
    prepare() {
      return {
        bind() {
          return {
            async first() { return { owner }; },
            async run() { return { meta: { changes: 0 } }; },
          };
        },
      };
    },
  };
  const env = {
    APP_ENV: 'preview',
    CLERK_FRONTEND_API_URL: issuer,
    SITE_ORIGIN: baseOrigin,
    CLERK_JWT_KEY: pem,
    CLERK_JWT_AUDIENCE: 'blog-api-preview',
    DB: db,
  };
  const now = Math.floor(Date.now() / 1000);
  const validToken = makeJwt(privateKey, {
    iss: issuer, sub, sid: 'sess_1', azp: aliasOrigin, aud: 'blog-api-preview',
    exp: now + 300, iat: now - 5, nbf: now - 5, v: 2, sts: 'active',
  });
  const ok = await authenticate(new Request(aliasOrigin + '/api/v1/me/membership', {
    headers: { authorization: 'Bearer ' + validToken, origin: aliasOrigin },
  }), env);
  assert.equal(ok.owner, owner);

  // Spoofed Origin header or mismatched azp must fail.
  await assert.rejects(
    authenticate(new Request(aliasOrigin + '/api/v1/me/membership', {
      headers: { authorization: 'Bearer ' + validToken, origin: 'https://yindongliang.com' },
    }), env),
    /FORBIDDEN/,
  );
  await assert.rejects(
    authenticate(new Request(baseOrigin + '/api/v1/me/membership', {
      headers: { authorization: 'Bearer ' + validToken, origin: baseOrigin },
    }), env),
    /UNAUTHENTICATED/,
  );
  await assert.rejects(
    authenticate(new Request('https://yindongliang.com/api/v1/me/membership', {
      headers: { authorization: 'Bearer ' + validToken, origin: 'https://yindongliang.com' },
    }), env),
    /FORBIDDEN/,
  );
  await assert.rejects(
    authenticate(new Request(aliasOrigin + '/api/v1/me/membership', {
      headers: { authorization: 'Bearer ' + validToken, origin: aliasOrigin, 'sec-fetch-site': 'cross-site' },
    }), env),
    /FORBIDDEN/,
  );
});

test('assertCloudflareTarget accepts canonical SITE_ORIGIN for preview branch alias and rejects drift', async t => {
  const registry = createLocalRegistry();
  const stage = 'preview';
  const worker = 'tcitry-blog-backend-preview';
  const databaseId = registry[stage].databaseId;
  const issuer = registry[stage].clerkIssuer;
  const canonicalOrigin = `https://${worker}.fixture.workers.dev`;
  const aliasOrigin = `https://feat-3177-${worker}.fixture.workers.dev`;
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  for (const file of ['0001_environment', '0002_application']) {
    sql.exec(readFileSync(new URL('../migrations/' + file + '.sql', import.meta.url), 'utf8'));
  }
  sql.prepare('INSERT INTO backend_environment VALUES(1,?)').run(stage);
  const config = buildBackendConfig(stage, registry);
  const bindings = [
    ...Object.entries({
      ...config.vars,
      SITE_ORIGIN: canonicalOrigin,
      AI_SEARCH_PUBLIC_URL: 'https://fixture.search.ai.cloudflare.com',
    }).map(([name, text]) => ({ name, text, type: 'plain_text' })),
    { name: 'CLERK_JWT_KEY', type: 'secret_text' },
    { name: 'DB', type: 'd1', database_id: databaseId },
    { name: 'TASKS', type: 'queue', queue_name: worker + '-tasks' },
    { name: 'CHAT', type: 'durable_object_namespace', class_name: 'ChatSession', namespace_id: 'ns-chat' },
    { name: 'REALTIME', type: 'durable_object_namespace', class_name: 'RealtimeRoom', namespace_id: 'ns-rt' },
    { name: 'ATTACHMENTS', type: 'r2_bucket', bucket_name: worker + '-attachments' },
    { name: 'CHAT_REFERENCES', type: 'r2_bucket', bucket_name: worker + '-references' },
  ];
  const env = { CLOUDFLARE_ACCOUNT_ID: 'f'.repeat(32), CLOUDFLARE_API_TOKEN: 'preview-token' };
  const prefix = 'https://api.cloudflare.com/client/v4/accounts/' + env.CLOUDFLARE_ACCOUNT_ID;
  const request = async (url, options) => {
    const path = url.slice(prefix.length);
    const ok = (result, result_info) => Response.json({ success: true, result, result_info, errors: [] });
    if (path === '/d1/database/' + databaseId + '/query') {
      return ok([{ success: true, results: sql.prepare(JSON.parse(options.body).sql).all() }]);
    }
    if (path === '/workers/scripts/' + worker + '/settings') return ok({ bindings });
    if (path === '/d1/database/' + databaseId) return ok({ name: worker + '-db', uuid: databaseId });
    if (path === '/queues?page=1&name=' + worker + '-tasks') {
      return ok([{
        queue_name: worker + '-tasks', queue_id: 'a'.repeat(32), settings: { delivery_paused: false },
        producers: [{ type: 'worker', script: worker }],
        consumers: [{ type: 'worker', script: worker, dead_letter_queue: worker + '-dlq', settings: { max_retries: 3 } }],
      }]);
    }
    if (path === '/queues?page=1&name=' + worker + '-dlq') {
      return ok([{ queue_name: worker + '-dlq', queue_id: 'b'.repeat(32), consumers_total_count: 0 }]);
    }
    if (path.startsWith('/workers/durable_objects/namespaces')) {
      return ok([
        { id: 'ns-chat', class: 'ChatSession', script: worker, use_sqlite: true },
        { id: 'ns-rt', class: 'RealtimeRoom', script: worker, use_sqlite: true },
      ], { page: 1, total_pages: 1 });
    }
    if (path.includes('/r2/buckets/')) {
      return ok(path.endsWith('/managed') ? { enabled: false } : { domains: [] });
    }
    throw Error('unexpected:' + path);
  };
  await assertCloudflareTarget({
    stage, worker, databaseId, issuer, origin: aliasOrigin, aiSearchUrl: 'https://fixture.search.ai.cloudflare.com/search',
  }, env, request);
  await assert.rejects(assertCloudflareTarget({
    stage, worker, databaseId, issuer, origin: 'https://feat-3177-other-preview.fixture.workers.dev',
    aiSearchUrl: 'https://fixture.search.ai.cloudflare.com/search',
  }, env, request), /Worker bindings/);
});
