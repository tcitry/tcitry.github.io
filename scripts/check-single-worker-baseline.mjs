// Read-only baseline inventory and preflight validator for merging tcitry-blog
// into the existing production backend Worker (tcitry-blog-backend-production).
// Performs zero mutating calls and never prints secrets, hook URLs, or PII.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const PRODUCTION_BASELINE = Object.freeze({
  accountId: '204c96c4c30f2f25afd657495d67fe4d',
  zoneId: '909e3d648badc090641c16802c4fede7',
  hostname: 'yindongliang.com',
  siteOrigin: 'https://yindongliang.com',
  siteWorker: 'tcitry-blog',
  siteScriptTag: 'ff93462689c3467aade51b8c03e7ee75',
  backendWorker: 'tcitry-blog-backend-production',
  backendScriptTag: 'e058919160a842b6b36de05071a054a8',
  compatibilityDate: '2026-09-07',
  backendCompatibilityFlags: Object.freeze(['nodejs_compat', 'global_fetch_strictly_public']),
  d1Name: 'tcitry-blog-backend-production-db',
  d1Id: '9d1912eb-c0be-40b3-bd7b-cc9aac35e8ae',
  expectedMigrationCount: 11,
  latestMigration: '0011_production_runtime.sql',
  durableObjects: Object.freeze({
    CHAT: Object.freeze({
      className: 'ChatSession',
      namespaceId: '3fbd2b227619475ea0c6c93c0922d3a0',
      useSqlite: true,
    }),
    REALTIME: Object.freeze({
      className: 'RealtimeRoom',
      namespaceId: 'c565ba6badbf4540ac5c7c325dc5e9a2',
      useSqlite: true,
    }),
  }),
  r2Buckets: Object.freeze({
    ATTACHMENTS: 'tcitry-blog-backend-production-attachments',
    CHAT_REFERENCES: 'tcitry-blog-backend-production-references',
  }),
  taskQueue: 'tcitry-blog-backend-production-tasks',
  taskQueueId: '9a532360b1704cecbfd49f2eb48abda0',
  dlqQueue: 'tcitry-blog-backend-production-dlq',
  dlqQueueId: 'a30578471a424e0796d926ca32ae2250',
  cronSchedule: '*/5 * * * *',
  clerkIssuer: 'https://clerk.yindongliang.com',
  clerkAudience: 'blog-api-production',
  clerkProPlanSlug: 'pro_user',
  aiSearchInstance: 'tcitry-blog-search',
  aiSearchPublicUrl: 'https://51d0a9ac-8952-4f29-a5f1-04b848286708.search.ai.cloudflare.com',
  aiGatewayId: 'tcitry-blog-chat',
  requiredBackendSecrets: Object.freeze([
    'CLERK_JWT_KEY',
    'CLOUDFLARE_API_TOKEN',
    'CONSULTATION_ADMIN_TOKEN_IDENTIFIER',
    'EMAIL_TOKEN_KEY',
    'INDEXNOW_RELEASE_SECRET',
  ]),
  limits: Object.freeze({
    paidScriptGzipBytes: 10 * 1024 * 1024,
    staticAssetCount: 20_000,
    d1DatabaseBytes: 10 * 1024 * 1024 * 1024,
  }),
});

const SECRET_VALUE_KEY = /(?:token|secret|password|authorization|key|cookie|email|hook_url)/i;

function bindingMap(bindings = []) {
  return new Map(bindings.map(binding => [binding.name, binding]));
}

function sameStringSet(actual = [], expected = []) {
  const left = [...new Set(actual)].sort();
  const right = [...new Set(expected)].sort();
  return left.length === right.length && left.every((value, idx) => value === right[idx]);
}

function sanitizeValue(value, key = '') {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    const safeMetadataKey = /^(?:email_mode|email_target|clerk_frontend_api_url|clerk_jwt_audience|clerk_pro_plan_slug|public_clerk_publishable_key|latestMigration)$/i.test(key);
    if (!safeMetadataKey && SECRET_VALUE_KEY.test(key) && !/^(?:[a-z0-9_-]+\.sql|pk_live_|blog-api-|pro_user|https:\/\/)/i.test(value)) {
      return '[redacted]';
    }
    if (/deploy_hooks\/[A-Za-z0-9_-]+/.test(value)) return '[redacted-hook-url]';
    if (/^Bearer\s+/i.test(value)) return '[redacted]';
    return value;
  }
  if (Array.isArray(value)) return value.map(item => sanitizeValue(item, key));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (/^(?:text|value)$/.test(k) && value.type === 'secret_text') continue;
      out[k] = sanitizeValue(v, k);
    }
    return out;
  }
  return value;
}

export function sanitizeBaselineReport(report) {
  return sanitizeValue(report);
}

/**
 * Validate a live (or synthetic) read-only production snapshot against the
 * approved immutable identities and repository configuration.
 */
export function evaluateSingleWorkerBaseline(snapshot, repoConfig = {}, expected = PRODUCTION_BASELINE) {
  const blockers = [];
  const discrepancies = [];
  const fail = (code, message) => blockers.push({ code, message });
  const warn = (code, message) => discrepancies.push({ code, message });

  const backend = snapshot?.backendWorker;
  const site = snapshot?.siteWorker;
  if (!backend) {
    fail('BACKEND_MISSING', 'Missing tcitry-blog-backend-production metadata.');
    return { ok: false, phase: 'unknown', blockers, discrepancies, checks: 0 };
  }

  let checks = 0;
  const check = (ok, code, message) => {
    checks++;
    if (!ok) fail(code, message);
  };

  // 1. Immutable backend script identity & compatibility
  check(backend.id === expected.backendWorker, 'BACKEND_NAME_DRIFT', `Expected backend Worker ${expected.backendWorker}.`);
  check(backend.tag === expected.backendScriptTag, 'BACKEND_TAG_DRIFT', `Backend script tag changed from ${expected.backendScriptTag}.`);
  check(backend.compatibilityDate === expected.compatibilityDate, 'COMPAT_DATE_DRIFT', 'Backend compatibility_date drifted.');
  check(sameStringSet(backend.compatibilityFlags, expected.backendCompatibilityFlags),
    'COMPAT_FLAGS_DRIFT', 'Backend compatibility_flags must include nodejs_compat and global_fetch_strictly_public.');
  check(backend.workersDev === false && backend.previewsEnabled === false,
    'BACKEND_PUBLIC_EXPOSURE', 'Backend workers.dev and preview URLs must stay disabled before cutover.');

  // 2. Backend bindings, secrets & privacy settings
  const bMap = bindingMap(backend.bindings);
  check(bMap.get('APP_ENV')?.text === 'production', 'APP_ENV_DRIFT', 'Backend APP_ENV must be production.');
  check(bMap.get('SITE_ORIGIN')?.text === expected.siteOrigin, 'SITE_ORIGIN_DRIFT', 'Backend SITE_ORIGIN must match production origin.');
  check(bMap.get('CLERK_FRONTEND_API_URL')?.text === expected.clerkIssuer, 'CLERK_ISSUER_DRIFT', 'Backend Clerk issuer drifted.');
  check(bMap.get('CLERK_JWT_AUDIENCE')?.text === expected.clerkAudience, 'CLERK_AUDIENCE_DRIFT', 'Backend Clerk JWT audience must remain strict.');
  check(bMap.get('CLERK_PRO_PLAN_SLUG')?.text === expected.clerkProPlanSlug, 'CLERK_PLAN_DRIFT', 'Backend Clerk Pro plan slug drifted.');
  check(bMap.get('AI_SEARCH_PUBLIC_URL')?.text === expected.aiSearchPublicUrl, 'AI_SEARCH_URL_DRIFT', 'Backend AI_SEARCH_PUBLIC_URL drifted.');
  for (const flag of ['CHAT_TARGET', 'EMAIL_TARGET', 'INDEXNOW_TARGET']) {
    check(bMap.get(flag)?.text === 'cloudflare', `${flag}_DRIFT`, `Backend ${flag} must be cloudflare.`);
  }
  for (const secretName of expected.requiredBackendSecrets) {
    check(bMap.get(secretName)?.type === 'secret_text', 'SECRET_MISSING', `Missing required secret_text binding ${secretName}.`);
  }

  // Privacy guard: invocation logs and traces must stay disabled on backend/merged Worker.
  const obs = backend.observability;
  check(obs?.redact_query_string === true, 'OBS_REDACT_OFF', 'Backend observability.redact_query_string must be true.');
  check(obs?.logs?.invocation_logs === false, 'OBS_INVOCATION_LOGS_ON', 'Backend invocation_logs must stay false to avoid private URL/request leaks.');
  check(obs?.traces?.enabled === false, 'OBS_TRACES_ON', 'Backend traces.enabled must stay false.');

  // 3. D1 database & migrations
  const dbBinding = bMap.get('DB');
  check(dbBinding?.type === 'd1' && (dbBinding.database_id ?? dbBinding.id) === expected.d1Id,
    'D1_BINDING_DRIFT', 'Backend DB binding UUID drifted.');
  check(snapshot.d1?.uuid === expected.d1Id && snapshot.d1?.name === expected.d1Name,
    'D1_METADATA_DRIFT', 'D1 database metadata drifted.');
  const migrations = snapshot.d1?.migrations ?? [];
  check(migrations.length === expected.expectedMigrationCount
    && migrations.at(-1)?.name === expected.latestMigration,
    'D1_MIGRATION_DRIFT', `Expected ${expected.expectedMigrationCount} D1 migrations ending with ${expected.latestMigration}.`);
  check(snapshot.d1?.runtime?.stage === 'production', 'D1_STAGE_DRIFT', 'D1 backend_environment.stage must be production.');
  check(snapshot.d1?.runtime?.social_mode === 'production', 'D1_SOCIAL_MODE_DRIFT', 'D1 social_runtime.mode must be production.');
  check(snapshot.d1?.runtime?.email_mode === 'active', 'D1_EMAIL_MODE_DRIFT', 'D1 email_runtime.mode must be active.');

  // 4. SQLite Durable Objects
  for (const [bindingName, spec] of Object.entries(expected.durableObjects)) {
    const binding = bMap.get(bindingName);
    const ns = (snapshot.doNamespaces ?? []).find(item => item.id === spec.namespaceId);
    check(binding?.type === 'durable_object_namespace'
      && binding.class_name === spec.className
      && binding.namespace_id === spec.namespaceId,
      `DO_BINDING_${bindingName}_DRIFT`, `${bindingName} binding drifted from ${spec.className}/${spec.namespaceId}.`);
    check(Boolean(ns)
      && ns.script === expected.backendWorker
      && ns.class === spec.className
      && ns.use_sqlite === spec.useSqlite,
      `DO_NAMESPACE_${bindingName}_DRIFT`, `${bindingName} namespace drifted or is not SQLite.`);
  }

  // 5. Private R2 buckets
  for (const [bindingName, bucketName] of Object.entries(expected.r2Buckets)) {
    const binding = bMap.get(bindingName);
    const privacy = snapshot.r2Privacy?.[bindingName];
    check(binding?.type === 'r2_bucket' && binding.bucket_name === bucketName,
      `R2_BINDING_${bindingName}_DRIFT`, `${bindingName} bucket name drifted.`);
    check(privacy?.managed === false && privacy?.customDomains === 0,
      `R2_PUBLIC_${bindingName}`, `${bindingName} bucket must keep managed and custom domains disabled.`);
  }

  // 6. Queues, single consumer, DLQ & Cron
  check(bMap.get('TASKS')?.type === 'queue' && bMap.get('TASKS')?.queue_name === expected.taskQueue,
    'QUEUE_BINDING_DRIFT', 'TASKS queue binding drifted.');
  const taskQ = snapshot.queues?.tasks;
  const dlqQ = snapshot.queues?.dlq;
  check(taskQ?.queue_id === expected.taskQueueId
    && taskQ?.queue_name === expected.taskQueue
    && taskQ?.producers_total_count === 1
    && taskQ?.producers?.[0]?.script === expected.backendWorker
    && taskQ?.consumers_total_count === 1
    && taskQ?.consumers?.[0]?.script === expected.backendWorker
    && taskQ?.consumers?.[0]?.dead_letter_queue === expected.dlqQueue
    && taskQ?.consumers?.[0]?.settings?.max_retries === 3,
    'QUEUE_TOPOLOGY_DRIFT', 'Task queue must have exactly one producer/consumer on backend Worker with max_retries=3 and expected DLQ.');
  check(dlqQ?.queue_id === expected.dlqQueueId
    && dlqQ?.queue_name === expected.dlqQueue
    && dlqQ?.consumers_total_count === 0,
    'DLQ_TOPOLOGY_DRIFT', 'DLQ identity drifted or gained unexpected consumers.');
  check((backend.schedules ?? []).length === 1 && backend.schedules[0]?.cron === expected.cronSchedule,
    'CRON_DRIFT', `Backend must keep single cron ${expected.cronSchedule}.`);

  // 7. Custom Domain ownership & conflicting routes
  const matchingDomains = (snapshot.customDomains ?? []).filter(domain => domain.hostname === expected.hostname);
  check(matchingDomains.length === 1 && matchingDomains[0].enabled === true,
    'CUSTOM_DOMAIN_COUNT', `Expected exactly one enabled Custom Domain record for ${expected.hostname}.`);
  const domainOwner = matchingDomains[0]?.service;
  let phase = 'invalid';
  if (domainOwner === expected.siteWorker) phase = 'pre-cutover';
  else if (domainOwner === expected.backendWorker) phase = 'post-cutover';
  check(phase !== 'invalid', 'CUSTOM_DOMAIN_OWNER_DRIFT',
    `Custom Domain ${expected.hostname} belongs to unexpected Worker (${domainOwner ?? 'none'}).`);
  check((snapshot.zoneRoutes ?? []).length === 0,
    'ZONE_ROUTE_CONFLICT', 'Unexpected zone-level Worker route conflicts with Custom Domain ownership.');

  // 8. Unexpected third-party Service Binding callers
  const unexpectedCallers = (snapshot.otherServiceCallers ?? []).filter(Boolean);
  check(unexpectedCallers.length === 0, 'UNEXPECTED_SERVICE_CALLER',
    `Found ${unexpectedCallers.length} unexpected Service Binding caller(s) targeting production Workers.`);

  // 9. Non-blocking discrepancies to reconcile in DEV-3180 / DEV-3181 / DEV-3183
  if (site) {
    if (site.observability?.logs?.invocation_logs === true || site.observability?.traces?.enabled === true) {
      warn('SITE_OBSERVABILITY_MISMATCH', 'Legacy site Worker enables invocation_logs/traces; merged Worker must keep backend privacy settings (false/false, redact_query_string=true).');
    }
    if (!bindingMap(site.bindings).has('A7S_SECRET_KEY')) {
      warn('A7S_SECRET_NOT_SET', 'A7S_SECRET_KEY is not configured on tcitry-blog; A7S crawler transform rule stays harmless until key is set.');
    }
  }
  if (phase === 'pre-cutover' && (backend.buildsTriggerCount ?? 0) === 0) {
    warn('BACKEND_BUILDS_NOT_WIRED', 'tcitry-blog-backend-production has no Workers Builds trigger yet (expected before DEV-3183).');
  }
  if (repoConfig?.wrangler?.name === expected.siteWorker) {
    warn('REPO_WRANGLER_SITE_IDENTITY', 'Root wrangler.jsonc still targets tcitry-blog rather than tcitry-blog-backend-production.');
  }
  if (repoConfig?.wrangler?.vars?.PUBLIC_CONVEX_URL) {
    warn('REPO_WRANGLER_LEGACY_CONVEX_VAR', 'Root wrangler.jsonc still carries legacy PUBLIC_CONVEX_URL var.');
  }
  if (snapshot.clerk?.githubEnabled === true) {
    warn('CLERK_GITHUB_OAUTH_ENABLED', 'Clerk production FAPI still reports oauth_github enabled; confirm sign-in policy independently.');
  }

  return {
    ok: blockers.length === 0,
    phase,
    checks,
    blockers,
    discrepancies,
  };
}

function loadCloudflareAuth() {
  const envToken = process.env.CLOUDFLARE_API_TOKEN?.trim();
  if (envToken) return envToken;
  const cfPath = path.join(os.homedir(), 'Library/Preferences/cloudflare/config/default.json');
  const cfg = JSON.parse(readFileSync(cfPath, 'utf8'));
  if (!cfg.oauth_token) throw new Error('Cloudflare OAuth token missing. Run `cf auth login` or set CLOUDFLARE_API_TOKEN.');
  return cfg.oauth_token;
}

async function fetchLiveSnapshot(token) {
  const accountId = PRODUCTION_BASELINE.accountId;
  const base = `https://api.cloudflare.com/client/v4/accounts/${accountId}`;
  const headers = { authorization: `Bearer ${token}` };
  const get = async url => {
    const response = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(20_000) });
    if (!response.ok) throw new Error(`Read-only GET failed (${response.status}) for ${new URL(url).pathname}`);
    return response.json();
  };
  const d1Select = async sql => {
    const response = await fetch(`${base}/d1/database/${PRODUCTION_BASELINE.d1Id}/query`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ sql }),
      redirect: 'error',
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new Error(`Read-only D1 SELECT failed (${response.status})`);
    const data = await response.json();
    if (!data?.success) throw new Error('Read-only D1 SELECT returned unsuccessful response');
    return data.result?.[0]?.results ?? [];
  };

  const [
    scripts,
    siteSettings,
    backendSettings,
    backendSubdomain,
    backendSchedules,
    domains,
    doNamespaces,
    d1Meta,
    d1Migrations,
    d1Runtime,
    r2AttM,
    r2AttC,
    r2RefM,
    r2RefC,
    qTasks,
    qDlq,
    zoneRoutes,
    siteTriggers,
    backendTriggers,
    siteHooks,
    aiSearch,
    aiGateway,
    liveRelease,
  ] = await Promise.all([
    get(`${base}/workers/scripts`),
    get(`${base}/workers/scripts/${PRODUCTION_BASELINE.siteWorker}/settings`),
    get(`${base}/workers/scripts/${PRODUCTION_BASELINE.backendWorker}/settings`),
    get(`${base}/workers/scripts/${PRODUCTION_BASELINE.backendWorker}/subdomain`),
    get(`${base}/workers/scripts/${PRODUCTION_BASELINE.backendWorker}/schedules`),
    get(`${base}/workers/domains/records`),
    get(`${base}/workers/durable_objects/namespaces?per_page=1000`),
    get(`${base}/d1/database/${PRODUCTION_BASELINE.d1Id}`),
    d1Select('SELECT id, name, applied_at FROM d1_migrations ORDER BY id'),
    d1Select(`SELECT
      (SELECT stage FROM backend_environment WHERE id=1) AS stage,
      (SELECT mode FROM social_runtime WHERE id=1) AS social_mode,
      (SELECT mode FROM email_runtime WHERE id=1) AS email_mode,
      (SELECT count(*) FROM outbox) AS outbox_total,
      (SELECT count(*) FROM outbox_reviews) AS outbox_reviews,
      (SELECT count(*) FROM chat_directory) AS chat_total,
      (SELECT count(*) FROM chat_directory WHERE deleted_at IS NULL) AS chat_active,
      (SELECT count(*) FROM comments) AS comments_total,
      (SELECT count(*) FROM bookmarks) AS bookmarks_total,
      (SELECT count(*) FROM comment_images) AS images_total,
      (SELECT updated_at FROM index_now LIMIT 1) AS indexnow_updated_at`),
    get(`${base}/r2/buckets/${PRODUCTION_BASELINE.r2Buckets.ATTACHMENTS}/domains/managed`),
    get(`${base}/r2/buckets/${PRODUCTION_BASELINE.r2Buckets.ATTACHMENTS}/domains/custom`),
    get(`${base}/r2/buckets/${PRODUCTION_BASELINE.r2Buckets.CHAT_REFERENCES}/domains/managed`),
    get(`${base}/r2/buckets/${PRODUCTION_BASELINE.r2Buckets.CHAT_REFERENCES}/domains/custom`),
    get(`${base}/queues?name=${PRODUCTION_BASELINE.taskQueue}`),
    get(`${base}/queues?name=${PRODUCTION_BASELINE.dlqQueue}`),
    get(`https://api.cloudflare.com/client/v4/zones/${PRODUCTION_BASELINE.zoneId}/workers/routes`),
    get(`${base}/builds/workers/${PRODUCTION_BASELINE.siteScriptTag}/triggers`),
    get(`${base}/builds/workers/${PRODUCTION_BASELINE.backendScriptTag}/triggers`).catch(() => ({ result: [] })),
    get(`${base}/builds/workers/${PRODUCTION_BASELINE.siteScriptTag}/deploy_hooks`).catch(() => ({ result: [] })),
    get(`${base}/ai-search/instances/${PRODUCTION_BASELINE.aiSearchInstance}`),
    get(`${base}/ai-gateway/gateways/${PRODUCTION_BASELINE.aiGatewayId}`),
    fetch(`${PRODUCTION_BASELINE.siteOrigin}/blog-release.json`, { signal: AbortSignal.timeout(15_000) }).then(r => r.json()),
  ]);

  const scriptList = scripts.result ?? [];
  const siteMeta = scriptList.find(item => item.id === PRODUCTION_BASELINE.siteWorker);
  const backendMeta = scriptList.find(item => item.id === PRODUCTION_BASELINE.backendWorker);
  const otherServiceCallers = [];
  for (const script of scriptList) {
    if (script.id === PRODUCTION_BASELINE.siteWorker || script.id === PRODUCTION_BASELINE.backendWorker) continue;
    const settings = await get(`${base}/workers/scripts/${script.id}/settings`);
    for (const binding of settings.result?.bindings ?? []) {
      if (binding.type === 'service'
        && (binding.service === PRODUCTION_BASELINE.siteWorker || binding.service === PRODUCTION_BASELINE.backendWorker)) {
        otherServiceCallers.push({ caller: script.id, binding: binding.name, target: binding.service });
      }
    }
  }

  return sanitizeBaselineReport({
    capturedAt: new Date().toISOString(),
    liveRelease,
    siteWorker: siteMeta && {
      id: siteMeta.id,
      tag: siteMeta.tag,
      compatibilityDate: siteSettings.result?.compatibility_date,
      compatibilityFlags: siteSettings.result?.compatibility_flags ?? [],
      observability: siteSettings.result?.observability,
      bindings: siteSettings.result?.bindings ?? [],
      buildsTriggerCount: (siteTriggers.result ?? []).length,
      deployHookCount: Array.isArray(siteHooks.result) ? siteHooks.result.length : 0,
    },
    backendWorker: backendMeta && {
      id: backendMeta.id,
      tag: backendMeta.tag,
      compatibilityDate: backendSettings.result?.compatibility_date,
      compatibilityFlags: backendSettings.result?.compatibility_flags ?? [],
      workersDev: backendSubdomain.result?.enabled === true,
      previewsEnabled: backendSubdomain.result?.previews_enabled === true,
      observability: backendSettings.result?.observability,
      bindings: backendSettings.result?.bindings ?? [],
      schedules: backendSchedules.result?.schedules ?? [],
      buildsTriggerCount: (backendTriggers.result ?? []).length,
    },
    customDomains: (domains.result ?? []).filter(d => /yindongliang\.com$/.test(d.hostname)),
    zoneRoutes: zoneRoutes.result ?? [],
    doNamespaces: (doNamespaces.result ?? []).filter(n => /tcitry-blog/.test(n.script ?? '')),
    d1: {
      uuid: d1Meta.result?.uuid,
      name: d1Meta.result?.name,
      numTables: d1Meta.result?.num_tables,
      fileSizeBytes: d1Meta.result?.file_size,
      migrations: d1Migrations,
      runtime: d1Runtime[0] ?? null,
    },
    r2Privacy: {
      ATTACHMENTS: {
        managed: r2AttM.result?.enabled,
        customDomains: (r2AttC.result?.domains ?? []).length,
      },
      CHAT_REFERENCES: {
        managed: r2RefM.result?.enabled,
        customDomains: (r2RefC.result?.domains ?? []).length,
      },
    },
    queues: {
      tasks: (qTasks.result ?? [])[0] ?? null,
      dlq: (qDlq.result ?? [])[0] ?? null,
    },
    aiSearch: {
      id: aiSearch.result?.id,
      publicEndpointId: aiSearch.result?.public_endpoint_id,
      aiGatewayId: aiSearch.result?.ai_gateway_id,
      status: aiSearch.result?.status,
    },
    aiGateway: {
      id: aiGateway.result?.id,
      modifiedAt: aiGateway.result?.modified_at,
    },
    otherServiceCallers,
  });
}

function renderPrivateMarkdown(snapshot, result, digest) {
  const lines = [
    '# DEV-3178 Single-Worker Production Baseline (Restricted Read-Only Snapshot)',
    '',
    `- **Captured At (UTC)**: \`${snapshot.capturedAt}\``,
    `- **Snapshot SHA-256**: \`${digest}\``,
    `- **Phase**: \`${result.phase}\``,
    `- **Checks Passed**: \`${result.ok}\` (${result.checks} checks, ${result.blockers.length} blockers, ${result.discrepancies.length} discrepancies)`,
    `- **Live Site Commit**: \`${snapshot.liveRelease?.siteCommit ?? 'unknown'}\``,
    `- **Live Content Commit**: \`${snapshot.liveRelease?.contentCommit ?? 'unknown'}\``,
    `- **Live Backend**: \`${snapshot.liveRelease?.backend ?? 'unknown'}\``,
    '',
    '## Immutable Resource Summary',
    '',
    `- Backend Worker: \`${snapshot.backendWorker?.id}\` (tag \`${snapshot.backendWorker?.tag}\`)`,
    `- Site Worker: \`${snapshot.siteWorker?.id}\` (tag \`${snapshot.siteWorker?.tag}\`)`,
    `- D1: \`${snapshot.d1?.name}\` (\`${snapshot.d1?.uuid}\`, ${snapshot.d1?.fileSizeBytes} bytes, ${snapshot.d1?.migrations?.length} migrations)`,
    `- Runtime Counters: \`${JSON.stringify(snapshot.d1?.runtime)}\``,
    `- Other Service Binding Callers: \`${snapshot.otherServiceCallers?.length ?? 0}\``,
    `- Deploy Hooks on Site Worker: \`${snapshot.siteWorker?.deployHookCount ?? 0}\``,
    `- Build Triggers (Site / Backend): \`${snapshot.siteWorker?.buildsTriggerCount ?? 0}\` / \`${snapshot.backendWorker?.buildsTriggerCount ?? 0}\``,
    '',
    '## Blockers',
    '',
    ...(result.blockers.length
      ? result.blockers.map(item => `- \`${item.code}\`: ${item.message}`)
      : ['- None']),
    '',
    '## Discrepancies (Tracked for DEV-3180 / DEV-3181 / DEV-3183)',
    '',
    ...(result.discrepancies.length
      ? result.discrepancies.map(item => `- \`${item.code}\`: ${item.message}`)
      : ['- None']),
    '',
    '## Sanitized Snapshot JSON',
    '',
    '```json',
    JSON.stringify(snapshot, null, 2),
    '```',
    '',
  ];
  return lines.join('\n');
}

async function main() {
  const { values } = parseArgs({
    options: {
      live: { type: 'boolean', default: false },
      'write-private': { type: 'string' },
    },
  });
  if (!values.live) {
    console.log('Usage: node scripts/check-single-worker-baseline.mjs --live [--write-private <path>]');
    return;
  }
  const root = fileURLToPath(new URL('../', import.meta.url));
  const wrangler = JSON.parse(readFileSync(path.join(root, 'wrangler.jsonc'), 'utf8'));
  const token = loadCloudflareAuth();
  const snapshot = await fetchLiveSnapshot(token);
  const result = evaluateSingleWorkerBaseline(snapshot, { wrangler });
  const digest = createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');

  if (values['write-private']) {
    const outputPath = path.resolve(root, values['write-private']);
    await mkdir(path.dirname(outputPath), { recursive: true, mode: 0o700 });
    await writeFile(outputPath, renderPrivateMarkdown(snapshot, result, digest), { mode: 0o600 });
  }

  console.log(JSON.stringify({
    ok: result.ok,
    phase: result.phase,
    checks: result.checks,
    snapshotSha256: digest,
    siteCommit: snapshot.liveRelease?.siteCommit,
    contentCommit: snapshot.liveRelease?.contentCommit,
    d1FileSizeBytes: snapshot.d1?.fileSizeBytes,
    d1Migrations: snapshot.d1?.migrations?.length,
    otherServiceCallers: snapshot.otherServiceCallers?.length,
    blockers: result.blockers,
    discrepancies: result.discrepancies,
  }, null, 2));

  if (!result.ok) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error?.message ?? 'Baseline check failed.');
    process.exitCode = 1;
  });
}
