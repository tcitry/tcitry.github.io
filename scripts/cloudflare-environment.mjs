import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

// This module is deliberately independent of the site's deployment, dotenv and
// Wrangler account selection. No implicit environment, inherited bindings or routes.
const environments = ['dev', 'preview', 'production'];
const generated = fileURLToPath(new URL('../.generated', import.meta.url));
const usage = 'Usage: npm run migration:env -- <dev|preview|production> [--local [--archive|--unified]] [--check]';

export const UNIFIED_RUN_WORKER_FIRST = Object.freeze([
  '/api/*',
  '/*.md',
  '/_a7s/*',
  '/404/',
  '/email/unsubscribe',
  '/email/unsubscribe/',
  '/indexnow/release',
]);

function requireCondition(ok, message) {
  if (!ok) throw new Error(message);
}

function exactKeys(value, keys, message) {
  requireCondition(value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)), message);
}

export function createLocalRegistry() {
  return Object.fromEntries(environments.map((stage, index) => {
    const host = `clerk-${stage}.example.invalid`;
    const mode = stage === 'production' ? 'live' : 'test';
    return [stage, {
      worker: `blog-backend-local-${stage}`,
      databaseId: `00000000-0000-4000-8000-00000000000${index + 1}`,
      clerkIssuer: `https://${host}`,
      clerkPublishableKey: `pk_${mode}_${Buffer.from(host + '$').toString('base64')}`,
      privateBuckets: true,
    }];
  }));
}

function validateRegistry(registry) {
  exactKeys(registry, environments, 'Registry must contain exactly dev, preview and production.');
  const databaseIds = new Set();
  const issuers = new Set();
  for (const stage of environments) {
    const entry = registry[stage];
    exactKeys(entry, ['worker', 'databaseId', 'clerkIssuer', 'clerkPublishableKey', 'privateBuckets'],
      `${stage}: missing or unexpected registry field.`);
    const { worker, databaseId, clerkIssuer, clerkPublishableKey, privateBuckets } = entry;
    // All physical resources inherit the same environment marker, including
    // dead letters. The longest derived bucket name must still fit in 63 chars.
    requireCondition(typeof worker === 'string' && worker.length <= 50
      && /^[a-z][a-z0-9]*(?:-[a-z0-9]+)+$/.test(worker) && worker.endsWith(`-${stage}`),
      `${stage}: invalid or mismatched backend Worker name.`);
    requireCondition(privateBuckets === true, `${stage}: confirm that both R2 buckets are private.`);
    requireCondition(typeof databaseId === 'string'
      && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(databaseId)
      && !/^0{8}-0{4}-0{4}-0{4}-0{12}$/.test(databaseId)
      && !databaseIds.has(databaseId.toLowerCase()), `${stage}: invalid or shared database ID.`);
    databaseIds.add(databaseId.toLowerCase());
    requireCondition(typeof clerkIssuer === 'string'
      && /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(clerkIssuer)
      && (stage !== 'production' || (!issuers.has(clerkIssuer) && !clerkIssuer.endsWith('.accounts.dev'))),
      `${stage}: invalid issuer or production Clerk issuer reused for testing.`);
    issuers.add(clerkIssuer);
    const mode = stage === 'production' ? 'live' : 'test';
    const encoded = Buffer.from(clerkIssuer.slice('https://'.length) + '$').toString('base64');
    const prefix = `pk_${mode}_`;
    requireCondition(typeof clerkPublishableKey === 'string' && clerkPublishableKey.startsWith(prefix)
      && [encoded, encoded.replace(/=+$/, '')].includes(
        clerkPublishableKey.slice(prefix.length).replaceAll('-', '+').replaceAll('_', '/')),
      `${stage}: Clerk key does not match issuer or mode.`);
  }
}

function localConfig(environment, registry, archive) {
  requireCondition(environments.includes(environment), usage);
  validateRegistry(registry);
  const { worker } = registry[environment];
  return {
    $schema: '../node_modules/wrangler/config-schema.json',
    // Never inherit an authenticated account for this local rehearsal file.
    account_id: archive ? 'local-archive-only' : 'local-dry-run-only',
    name: archive ? `${worker}-offline` : worker,
    compatibility_date: '2026-09-07',
    workers_dev: false,
    preview_urls: false,
    routes: [],
    send_metrics: false,
    observability: {
      enabled: false, redact_query_string: true,
      logs: { enabled: false, invocation_logs: false, persist: false },
      traces: { enabled: false, persist: false },
    },
  };
}

// No Worker entry point, application variables, queue or database. The archive
// is available only to a separate command-line rehearsal, never to site traffic.
export function buildArchiveConfig(environment, registry) {
  const config = localConfig(environment, registry, true);
  return {
    ...config,
    r2_buckets: [{ binding: 'ARCHIVES', bucket_name: `${registry[environment].worker}-archives`, remote: false }],
  };
}

export function assertArchiveConfig(config, environment, registry) {
  requireCondition(isDeepStrictEqual(config, buildArchiveConfig(environment, registry)),
    'Archive configuration differs from the approved offline environment.');
}

export function buildBackendConfig(environment, registry) {
  const config = localConfig(environment, registry, false);
  const { worker, databaseId, clerkIssuer } = registry[environment];
  return {
    ...config,
    main: '../worker/backend.ts',
    compatibility_flags: ['nodejs_compat', 'global_fetch_strictly_public'],
    vars: {
      APP_ENV: environment,
      CLERK_FRONTEND_API_URL: clerkIssuer,
      BACKEND_READS_ENABLED: 'false',
      BACKEND_WRITES_ENABLED: 'false',
      SIDE_EFFECTS_ENABLED: 'false',
      CLOUDFLARE_EMAIL_ENABLED: 'false',
    },
    d1_databases: [{
      binding: 'DB', database_name: `${worker}-db`, database_id: databaseId,
      migrations_dir: '../migrations', remote: false,
    }],
    r2_buckets: [
      { binding: 'ATTACHMENTS', bucket_name: `${worker}-attachments`, remote: false },
      { binding: 'CHAT_REFERENCES', bucket_name: `${worker}-references`, remote: false },
    ],
    queues: {
      producers: [{ binding: 'TASKS', queue: `${worker}-tasks`, remote: false }],
      consumers: [{ queue: `${worker}-tasks`, dead_letter_queue: `${worker}-dlq`, max_retries: 3 }],
    },
    durable_objects: { bindings: [
      { name: 'REALTIME', class_name: 'RealtimeRoom' },
      { name: 'CHAT', class_name: 'ChatSession' },
    ] },
    migrations: [{ tag: 'v1', new_sqlite_classes: ['RealtimeRoom', 'ChatSession'] }],
    triggers: { crons: ['*/5 * * * *'] },
  };
}

export function assertBackendConfig(config, environment, registry) {
  // Strict equality catches additional bindings, overrides, custom build hooks,
  // remote flags and cron changes without echoing the offending value.
  requireCondition(isDeepStrictEqual(config, buildBackendConfig(environment, registry)),
    'Backend configuration differs from the approved local environment.');
}

export function buildUnifiedConfig(environment, registry) {
  const config = localConfig(environment, registry, false);
  const { worker, databaseId, clerkIssuer, clerkPublishableKey } = registry[environment];
  return {
    ...config,
    main: '../worker/unified.ts',
    compatibility_flags: ['nodejs_compat', 'global_fetch_strictly_public'],
    vars: {
      APP_ENV: environment,
      BLOG_BACKEND: 'cloudflare',
      BLOG_STAGE: environment,
      CLERK_FRONTEND_API_URL: clerkIssuer,
      PUBLIC_CLERK_PUBLISHABLE_KEY: clerkPublishableKey,
      BACKEND_READS_ENABLED: 'false',
      BACKEND_WRITES_ENABLED: 'false',
      SIDE_EFFECTS_ENABLED: 'false',
      CLOUDFLARE_EMAIL_ENABLED: 'false',
    },
    assets: {
      binding: 'ASSETS',
      directory: '../dist',
      html_handling: 'force-trailing-slash',
      run_worker_first: [...UNIFIED_RUN_WORKER_FIRST],
    },
    d1_databases: [{
      binding: 'DB', database_name: `${worker}-db`, database_id: databaseId,
      migrations_dir: '../migrations', remote: false,
    }],
    r2_buckets: [
      { binding: 'ATTACHMENTS', bucket_name: `${worker}-attachments`, remote: false },
      { binding: 'CHAT_REFERENCES', bucket_name: `${worker}-references`, remote: false },
    ],
    queues: {
      producers: [{ binding: 'TASKS', queue: `${worker}-tasks`, remote: false }],
      consumers: [{ queue: `${worker}-tasks`, dead_letter_queue: `${worker}-dlq`, max_retries: 3 }],
    },
    durable_objects: { bindings: [
      { name: 'REALTIME', class_name: 'RealtimeRoom' },
      { name: 'CHAT', class_name: 'ChatSession' },
    ] },
    migrations: [{ tag: 'v1', new_sqlite_classes: ['RealtimeRoom', 'ChatSession'] }],
    triggers: { crons: ['*/5 * * * *'] },
  };
}

export function assertUnifiedConfig(config, environment, registry) {
  requireCondition(isDeepStrictEqual(config, buildUnifiedConfig(environment, registry)),
    'Unified Worker configuration differs from the approved local environment.');
}

async function readJSON(file) {
  try {
    const target = path.join(generated, file);
    if ((await lstat(target)).isFile()) return JSON.parse(await readFile(target, 'utf8'));
  } catch { /* JSON parse errors could include sensitive input. */ }
  throw new Error(`Cannot read .generated/${file} as a regular JSON file.`);
}

async function main([environment, ...options]) {
  const archive = options.includes('--archive');
  const unified = options.includes('--unified');
  requireCondition(environments.includes(environment) && new Set(options).size === options.length
    && !(archive && unified)
    && (!archive || options.includes('--local'))
    && options.every(option => ['--local', '--check', '--archive', '--unified'].includes(option)), usage);
  if (!options.includes('--check')) await mkdir(generated, { recursive: true, mode: 0o700 });
  requireCondition((await lstat(generated)).isDirectory(), 'Expected .generated to be a directory.');
  const registry = options.includes('--local') ? createLocalRegistry() : await readJSON('cloudflare-environments.json');
  const kind = archive ? 'archive' : unified ? 'unified' : 'backend';
  const file = `wrangler-${kind}.${environment}.json`;
  if (!options.includes('--check')) {
    const config = archive
      ? buildArchiveConfig(environment, registry)
      : unified
        ? buildUnifiedConfig(environment, registry)
        : buildBackendConfig(environment, registry);
    const temp = path.join(generated, `.${file}.${randomUUID()}.tmp`);
    await writeFile(temp, JSON.stringify(config, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    try {
      await rename(temp, path.join(generated, file));
    } catch (error) {
      await unlink(temp).catch(() => {});
      throw error;
    }
  }
  const verify = archive ? assertArchiveConfig : unified ? assertUnifiedConfig : assertBackendConfig;
  verify(await readJSON(file), environment, registry);
  console.log(`Verified local-only config .generated/${file}. No deployment or remote resource checks performed.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.code ? 'Cannot access the local backend configuration directory.' : error.message);
    process.exitCode = 1;
  });
}
