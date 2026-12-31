import assert from 'node:assert/strict';
import test from 'node:test';
import {
  PRODUCTION_BASELINE,
  evaluateSingleWorkerBaseline,
  sanitizeBaselineReport,
} from '../scripts/check-single-worker-baseline.mjs';

function makeSnapshot(phase = 'pre-cutover') {
  const b = PRODUCTION_BASELINE;
  return {
    capturedAt: '2026-12-31T15:30:00.000Z',
    liveRelease: {
      siteCommit: 'cacd888112b2939471ca0254dda6ddd31aa8dc48',
      contentCommit: 'c7526fbefc410655e24a84d6c8c20e5e2afb6f4e',
      backend: 'cloudflare',
    },
    siteWorker: {
      id: b.siteWorker,
      tag: b.siteScriptTag,
      compatibilityDate: b.compatibilityDate,
      compatibilityFlags: [],
      observability: { logs: { invocation_logs: true }, traces: { enabled: true } },
      bindings: [{ name: 'ASSETS', type: 'assets' }],
      buildsTriggerCount: 2,
      deployHookCount: 1,
    },
    backendWorker: {
      id: b.backendWorker,
      tag: b.backendScriptTag,
      compatibilityDate: b.compatibilityDate,
      compatibilityFlags: [...b.backendCompatibilityFlags],
      workersDev: false,
      previewsEnabled: false,
      observability: {
        redact_query_string: true,
        logs: { invocation_logs: false },
        traces: { enabled: false },
      },
      schedules: [{ cron: b.cronSchedule }],
      buildsTriggerCount: 0,
      bindings: [
        { name: 'APP_ENV', type: 'plain_text', text: 'production' },
        { name: 'SITE_ORIGIN', type: 'plain_text', text: b.siteOrigin },
        { name: 'CLERK_FRONTEND_API_URL', type: 'plain_text', text: b.clerkIssuer },
        { name: 'CLERK_JWT_AUDIENCE', type: 'plain_text', text: b.clerkAudience },
        { name: 'CLERK_PRO_PLAN_SLUG', type: 'plain_text', text: b.clerkProPlanSlug },
        { name: 'AI_SEARCH_PUBLIC_URL', type: 'plain_text', text: b.aiSearchPublicUrl },
        { name: 'CHAT_TARGET', type: 'plain_text', text: 'cloudflare' },
        { name: 'EMAIL_TARGET', type: 'plain_text', text: 'cloudflare' },
        { name: 'INDEXNOW_TARGET', type: 'plain_text', text: 'cloudflare' },
        ...b.requiredBackendSecrets.map(name => ({ name, type: 'secret_text' })),
        { name: 'DB', type: 'd1', database_id: b.d1Id },
        {
          name: 'CHAT',
          type: 'durable_object_namespace',
          class_name: b.durableObjects.CHAT.className,
          namespace_id: b.durableObjects.CHAT.namespaceId,
        },
        {
          name: 'REALTIME',
          type: 'durable_object_namespace',
          class_name: b.durableObjects.REALTIME.className,
          namespace_id: b.durableObjects.REALTIME.namespaceId,
        },
        { name: 'ATTACHMENTS', type: 'r2_bucket', bucket_name: b.r2Buckets.ATTACHMENTS },
        { name: 'CHAT_REFERENCES', type: 'r2_bucket', bucket_name: b.r2Buckets.CHAT_REFERENCES },
        { name: 'TASKS', type: 'queue', queue_name: b.taskQueue },
      ],
    },
    customDomains: [{
      hostname: b.hostname,
      service: phase === 'post-cutover' ? b.backendWorker : b.siteWorker,
      enabled: true,
    }],
    zoneRoutes: [],
    doNamespaces: [
      { id: b.durableObjects.CHAT.namespaceId, script: b.backendWorker, class: 'ChatSession', use_sqlite: true },
      { id: b.durableObjects.REALTIME.namespaceId, script: b.backendWorker, class: 'RealtimeRoom', use_sqlite: true },
    ],
    d1: {
      uuid: b.d1Id,
      name: b.d1Name,
      fileSizeBytes: 847872,
      migrations: Array.from({ length: 11 }, (_, idx) => ({
        id: idx + 1,
        name: idx === 10 ? b.latestMigration : `000${idx + 1}_m.sql`,
      })),
      runtime: { stage: 'production', social_mode: 'production', email_mode: 'active' },
    },
    r2Privacy: {
      ATTACHMENTS: { managed: false, customDomains: 0 },
      CHAT_REFERENCES: { managed: false, customDomains: 0 },
    },
    queues: {
      tasks: {
        queue_id: b.taskQueueId,
        queue_name: b.taskQueue,
        producers_total_count: 1,
        producers: [{ script: b.backendWorker, type: 'worker' }],
        consumers_total_count: 1,
        consumers: [{ script: b.backendWorker, dead_letter_queue: b.dlqQueue, settings: { max_retries: 3 } }],
      },
      dlq: {
        queue_id: b.dlqQueueId,
        queue_name: b.dlqQueue,
        consumers_total_count: 0,
      },
    },
    otherServiceCallers: [],
    clerk: { githubEnabled: false },
  };
}

test('accepts exact pre-cutover and post-cutover baselines and flags expected repo discrepancies', () => {
  const pre = evaluateSingleWorkerBaseline(makeSnapshot('pre-cutover'), {
    wrangler: { name: 'tcitry-blog', vars: { PUBLIC_CONVEX_URL: 'https://old.convex.cloud' } },
  });
  assert.equal(pre.ok, true);
  assert.equal(pre.phase, 'pre-cutover');
  assert.equal(pre.blockers.length, 0);
  const codes = new Set(pre.discrepancies.map(d => d.code));
  assert.ok(codes.has('SITE_OBSERVABILITY_MISMATCH'));
  assert.ok(codes.has('A7S_SECRET_NOT_SET'));
  assert.ok(codes.has('BACKEND_BUILDS_NOT_WIRED'));
  assert.ok(codes.has('REPO_WRANGLER_SITE_IDENTITY'));
  assert.ok(codes.has('REPO_WRANGLER_LEGACY_CONVEX_VAR'));

  const post = evaluateSingleWorkerBaseline(makeSnapshot('post-cutover'));
  assert.equal(post.ok, true);
  assert.equal(post.phase, 'post-cutover');
});

test('fails closed on DO, D1, R2, Queue, secret, observability, domain, or caller drift', () => {
  const cases = [
    ['DO_NAMESPACE_CHAT_DRIFT', s => { s.doNamespaces[0].id = '0'.repeat(32); }],
    ['DO_NAMESPACE_REALTIME_DRIFT', s => { s.doNamespaces[1].use_sqlite = false; }],
    ['D1_BINDING_DRIFT', s => { s.backendWorker.bindings.find(b => b.name === 'DB').database_id = '0'.repeat(32); }],
    ['D1_MIGRATION_DRIFT', s => { s.d1.migrations.pop(); }],
    ['R2_PUBLIC_ATTACHMENTS', s => { s.r2Privacy.ATTACHMENTS.managed = true; }],
    ['QUEUE_TOPOLOGY_DRIFT', s => { s.queues.tasks.consumers_total_count = 2; }],
    ['DLQ_TOPOLOGY_DRIFT', s => { s.queues.dlq.consumers_total_count = 1; }],
    ['SECRET_MISSING', s => { s.backendWorker.bindings = s.backendWorker.bindings.filter(b => b.name !== 'EMAIL_TOKEN_KEY'); }],
    ['OBS_INVOCATION_LOGS_ON', s => { s.backendWorker.observability.logs.invocation_logs = true; }],
    ['CUSTOM_DOMAIN_OWNER_DRIFT', s => { s.customDomains[0].service = 'rogue-worker'; }],
    ['ZONE_ROUTE_CONFLICT', s => { s.zoneRoutes.push({ pattern: 'yindongliang.com/*' }); }],
    ['UNEXPECTED_SERVICE_CALLER', s => { s.otherServiceCallers.push({ caller: 'other-worker', binding: 'B', target: 'tcitry-blog' }); }],
    ['COMPAT_FLAGS_DRIFT', s => { s.backendWorker.compatibilityFlags = ['nodejs_compat']; }],
    ['CLERK_AUDIENCE_DRIFT', s => { s.backendWorker.bindings.find(b => b.name === 'CLERK_JWT_AUDIENCE').text = 'blog-api-production,convex'; }],
  ];
  for (const [expectedCode, mutate] of cases) {
    const snap = makeSnapshot('pre-cutover');
    mutate(snap);
    const result = evaluateSingleWorkerBaseline(snap);
    assert.equal(result.ok, false, expectedCode);
    assert.ok(result.blockers.some(b => b.code === expectedCode), `Expected blocker ${expectedCode}, got ${JSON.stringify(result.blockers)}`);
  }
});

test('sanitizeBaselineReport strips secrets, hook URLs, and bearer tokens', () => {
  const sanitized = sanitizeBaselineReport({
    hook: 'https://api.cloudflare.com/client/v4/workers/builds/deploy_hooks/super_secret_123',
    authorization: 'Bearer eyJhbGciOi.fake.token',
    secret: { type: 'secret_text', text: 'raw-secret-value' },
    api_token: 'cf-token-value',
    migration: '0011_production_runtime.sql',
  });
  const text = JSON.stringify(sanitized);
  assert.doesNotMatch(text, /super_secret_123|eyJhbGciOi|raw-secret-value|cf-token-value/);
  assert.equal(sanitized.migration, '0011_production_runtime.sql');
});
