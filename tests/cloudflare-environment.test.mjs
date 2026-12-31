import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  UNIFIED_RUN_WORKER_FIRST, assertArchiveConfig, assertBackendConfig, assertUnifiedConfig,
  buildArchiveConfig, buildBackendConfig, buildUnifiedConfig, createLocalRegistry,
} from '../scripts/cloudflare-environment.mjs';

test('standalone backend configurations isolate all physical resources and prohibit external side effects', () => {
  const registry = createLocalRegistry();
  const resources = new Set();
  for (const stage of ['dev', 'preview', 'production']) {
    const config = buildBackendConfig(stage, registry);
    assertBackendConfig(config, stage, registry);
    const [database] = config.d1_databases;
    const [attachments] = config.r2_buckets;
    assert.equal(config.r2_buckets.length, 2);
    const refs = config.r2_buckets[1];
    assert.equal(refs.binding,'CHAT_REFERENCES');
    assert.equal(refs.remote,false);
    assert.deepEqual(config.compatibility_flags,['nodejs_compat','global_fetch_strictly_public']);
    const archive = buildArchiveConfig(stage, registry);
    assertArchiveConfig(archive, stage, registry);
    const [archives] = archive.r2_buckets;
    assert.equal(archive.r2_buckets.length, 1);
    assert.notEqual(archive.account_id, config.account_id);
    assert.equal(archive.workers_dev, false);
    assert.equal(archive.preview_urls, false);
    assert.deepEqual(archive.routes, []);
    for (const key of ['main', 'vars', 'secrets', 'queues', 'd1_databases', 'durable_objects', 'triggers', 'services']) {
      assert.ok(!Object.hasOwn(archive, key));
    }
    const [producer] = config.queues.producers;
    const [consumer] = config.queues.consumers;
    assert.deepEqual([database, attachments, archives, producer].map(item => item.binding),
      ['DB', 'ATTACHMENTS', 'ARCHIVES', 'TASKS']);
    for (const binding of [database, attachments, archives, producer]) assert.equal(binding.remote, false);
    assert.equal(consumer.queue, producer.queue);
    for (const resource of [config.name, archive.name, database.database_name, database.database_id,
      attachments.bucket_name, refs.bucket_name, archives.bucket_name, producer.queue, consumer.dead_letter_queue]) {
      assert.ok(resource && !resources.has(resource));
      resources.add(resource);
    }
    assert.deepEqual(config.durable_objects.bindings, [
      { name: 'REALTIME', class_name: 'RealtimeRoom' },
      { name: 'CHAT', class_name: 'ChatSession' },
    ]);
    assert.deepEqual(config.migrations[0].new_sqlite_classes, ['RealtimeRoom', 'ChatSession']);
    assert.equal(config.triggers.crons.length, 1);
    assert.equal(config.account_id, 'local-dry-run-only');
    assert.equal(config.workers_dev, false);
    assert.equal(config.preview_urls, false);
    assert.deepEqual(config.routes, []);
    assert.equal(config.observability.redact_query_string, true);
    assert.equal(config.observability.logs.invocation_logs, false);
    assert.deepEqual(config.vars, {
      APP_ENV: stage, CLERK_FRONTEND_API_URL: registry[stage].clerkIssuer,
      BACKEND_READS_ENABLED: 'false', BACKEND_WRITES_ENABLED: 'false',
      SIDE_EFFECTS_ENABLED: 'false', CLOUDFLARE_EMAIL_ENABLED: 'false',
    });
  }
});

test('rejects incomplete or mixed environments, including changes outside the selected row', () => {
  for (const change of [
    r => delete r.production,
    r => r.preview.worker = r.production.worker,
    r => r.preview.databaseId = r.production.databaseId,
    r => r.production.databaseId = 'invalid',
    r => r.preview.privateBuckets = false,
    r => r.dev.clerkIssuer = 'https://dev.example.invalid/path',
    r => r.preview.clerkPublishableKey = r.production.clerkPublishableKey,
    r => r.production.clerkIssuer = r.dev.clerkIssuer,
    r => r.production.clerkPublishableKey = r.dev.clerkPublishableKey,
    r => r.dev.worker = '../non-local-dev',
    r => r.dev.account_id = 'unexpected',
  ]) {
    const registry = createLocalRegistry();
    change(registry);
    assert.throws(() => buildBackendConfig('dev', registry));
    assert.throws(() => buildArchiveConfig('dev', registry));
  }
  const registry = createLocalRegistry();
  registry.preview.clerkIssuer = registry.dev.clerkIssuer;
  registry.preview.clerkPublishableKey = registry.dev.clerkPublishableKey;
  assert.doesNotThrow(() => buildBackendConfig('preview', registry));
  registry.production.clerkIssuer = registry.dev.clerkIssuer;
  registry.production.clerkPublishableKey = registry.dev.clerkPublishableKey.replace('pk_test_', 'pk_live_');
  assert.throws(() => buildBackendConfig('production', registry), /issuer/);
});

test('preflight rejects drift and hidden Wrangler overrides without displaying values', () => {
  const registry = createLocalRegistry();
  const prod = buildBackendConfig('production', registry);
  const archive = buildArchiveConfig('dev', registry);
  for (const change of [
    c => c.vars.BACKEND_READS_ENABLED = 'true',
    c => c.vars.BACKEND_WRITES_ENABLED = 'true',
    c => delete c.vars.BACKEND_WRITES_ENABLED,
    c => c.vars.BACKEND_READS_ENABLED = false,
    c => c.r2_buckets.push(archive.r2_buckets[0]),
    c => c.r2_buckets[0].bucket_name = archive.r2_buckets[0].bucket_name,
    c => c.vars.SIDE_EFFECTS_ENABLED = 'true',
    c => c.vars.CLOUDFLARE_EMAIL_ENABLED = 'true',
    c => c.queues.consumers[0].dead_letter_queue = prod.queues.consumers[0].dead_letter_queue,
    c => c.r2_buckets[0].remote = true,
    c => c.d1_databases[0].preview_database_id = prod.d1_databases[0].database_id,
    c => c.durable_objects.bindings[0].script_name = prod.name,
    c => c.observability.redact_query_string = false,
    c => c.env = { production: prod },
    c => c.vars.UNEXPECTED = 'do-not-print',
  ]) {
    const config = buildBackendConfig('dev', registry);
    change(config);
    assert.throws(() => assertBackendConfig(config, 'dev', registry), error =>
      error.message.includes('differs') && !error.message.includes('do-not-print'));
  }
});

test('archive preflight rejects application bindings, public entry points, foreign buckets and shared identities', () => {
  const registry = createLocalRegistry();
  const online = buildBackendConfig('dev', registry);
  for (const change of [
    c => c.r2_buckets = online.r2_buckets,
    c => c.r2_buckets[0].remote = true,
    c => c.r2_buckets[0].bucket_name = buildArchiveConfig('production', registry).r2_buckets[0].bucket_name,
    c => c.r2_buckets.push(online.r2_buckets[0]),
    c => c.account_id = online.account_id,
    c => c.name = online.name,
    c => c.main = online.main,
    c => c.vars = online.vars,
    c => c.d1_databases = online.d1_databases,
    c => c.queues = online.queues,
    c => c.workers_dev = true,
    c => c.routes = ['example.invalid/*'],
    c => c.build = { command: 'unexpected' },
  ]) {
    const config = buildArchiveConfig('dev', registry);
    change(config);
    assert.throws(() => assertArchiveConfig(config, 'dev', registry), /differs/);
  }
  assert.throws(() => assertArchiveConfig(online, 'dev', registry), /differs/);
  assert.throws(() => assertBackendConfig(buildArchiveConfig('dev', registry), 'dev', registry), /differs/);
});

test('CLI only writes ignored local files, can check without rewriting and passes the installed Wrangler parser', t => {
  const cwd = realpathSync(mkdtempSync(path.join(tmpdir(), 'blog-backend-env-')));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(path.join(cwd, 'scripts'));
  const script = 'scripts/cloudflare-environment.mjs';
  copyFileSync(new URL(`../${script}`, import.meta.url), path.join(cwd, script));
  const run = (...args) => spawnSync(process.execPath, args, {
    cwd, encoding: 'utf8',
    env: { HOME: cwd, WRANGLER_SEND_METRICS: 'false', WRANGLER_HIDE_BANNER: 'true' },
  });
  for (const args of [[], ['../production'], ['dev', '--deploy'], ['dev', '--local', '--local'], ['dev']]) {
    assert.equal(run(script, ...args).status, 1);
  }
  const pathToFile = path.join(cwd, '.generated/wrangler-backend.dev.json');
  const registryPath = path.join(cwd, '.generated/cloudflare-environments.json');
  writeFileSync(registryPath, '{ "malformed": "do-not-print", }');
  const failure = run(script, 'dev');
  assert.equal(failure.status, 1);
  assert.doesNotMatch(failure.stderr, /do-not-print/);
  assert.equal(run(script, 'dev', '--local').status, 0);
  assert.equal(run(script, 'dev', '--local', '--check').status, 0);
  assert.equal(statSync(pathToFile).mode & 0o077, 0);
  const wrangler = fileURLToPath(import.meta.resolve('wrangler'));
  const check = run('-e', `
    const {unstable_readConfig} = require(process.argv[1]);
    const parsed = unstable_readConfig({config: process.argv[2]});
    require("node:assert/strict").equal(parsed.main, require("node:path").resolve("worker/backend.ts"));
  `, wrangler, pathToFile);
  assert.equal(check.status, 0, check.stderr);
  assert.doesNotMatch(check.stderr, /unexpected fields|invalid|deprecated/i);
  const archiveFile = path.join(cwd, '.generated/wrangler-archive.dev.json');
  const backend = readFileSync(pathToFile, 'utf8');
  assert.equal(run(script, 'dev', '--archive', '--local').status, 0);
  assert.equal(run(script, 'dev', '--archive', '--local', '--check').status, 0);
  assert.equal(statSync(archiveFile).mode & 0o077, 0);
  assert.equal(readFileSync(pathToFile, 'utf8'), backend);
  const parsedArchive = run('-e', `
    const {unstable_readConfig} = require(process.argv[1]);
    const parsed = unstable_readConfig({config: process.argv[2]});
    const assert = require("node:assert/strict");
    assert.equal(parsed.main, undefined);
    assert.deepEqual(parsed.r2_buckets.map(b => b.binding), ['ARCHIVES']);
  `, wrangler, archiveFile);
  assert.equal(parsedArchive.status, 0, parsedArchive.stderr);
  writeFileSync(archiveFile, backend);
  assert.equal(run(script, 'dev', '--archive', '--local', '--check').status, 1);
  writeFileSync(pathToFile, '{}');
  assert.equal(run(script, 'dev', '--local', '--check').status, 1);
  assert.equal(readFileSync(pathToFile, 'utf8'), '{}');
  const registry = createLocalRegistry();
  registry.dev.worker = 'independent-dev';
  writeFileSync(registryPath, JSON.stringify(registry));
  assert.equal(run(script, 'dev', '--archive').status, 1);
  assert.equal(readFileSync(archiveFile, 'utf8'), backend);
  assert.equal(run(script, 'dev').status, 0);
  assert.equal(run(script, 'dev', '--check').status, 0);
  assert.equal(JSON.parse(readFileSync(pathToFile, 'utf8')).name, 'independent-dev');
});

test('unified single-Worker configurations reuse backend identity, drop service bindings and enforce privacy', t => {
  const registry = createLocalRegistry();
  for (const stage of ['dev', 'preview', 'production']) {
    const config = buildUnifiedConfig(stage, registry);
    assertUnifiedConfig(config, stage, registry);
    assert.equal(config.name, registry[stage].worker);
    assert.equal(config.main, '../worker/unified.ts');
    assert.deepEqual(config.compatibility_flags, ['nodejs_compat', 'global_fetch_strictly_public']);
    assert.equal(config.services, undefined);
    assert.equal(config.vars.PUBLIC_CONVEX_URL, undefined);
    assert.equal(config.vars.BLOG_BACKEND, 'cloudflare');
    assert.equal(config.vars.BLOG_STAGE, stage);
    assert.equal(config.assets.binding, 'ASSETS');
    assert.deepEqual(config.assets.run_worker_first, [...UNIFIED_RUN_WORKER_FIRST]);
    assert.ok(config.assets.run_worker_first.includes('/indexnow/release'));
    assert.equal(config.observability.redact_query_string, true);
    assert.equal(config.observability.logs.invocation_logs, false);
    assert.equal(config.observability.traces.enabled, false);
    assert.deepEqual(config.migrations, [{ tag: 'v1', new_sqlite_classes: ['RealtimeRoom', 'ChatSession'] }]);
    assert.deepEqual(config.triggers.crons, ['*/5 * * * *']);
    assert.equal(config.r2_buckets.length, 2);
  }
  for (const mutate of [
    c => c.services = [{ binding: 'BACKEND', service: registry.dev.worker }],
    c => c.observability.logs.invocation_logs = true,
    c => c.observability.traces.enabled = true,
    c => c.compatibility_flags = ['nodejs_compat'],
    c => c.migrations[0].tag = 'v2',
    c => c.migrations[0].new_sqlite_classes = ['ChatSession'],
    c => c.vars.PUBLIC_CONVEX_URL = 'https://legacy.convex.cloud',
    c => c.r2_buckets.push({ binding: 'ARCHIVES', bucket_name: 'x', remote: false }),
    c => c.assets.run_worker_first = ['/api/*'],
  ]) {
    const config = buildUnifiedConfig('dev', registry);
    mutate(config);
    assert.throws(() => assertUnifiedConfig(config, 'dev', registry), /differs/);
  }
  const cwd = realpathSync(mkdtempSync(path.join(tmpdir(), 'blog-unified-env-')));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(path.join(cwd, 'scripts'));
  mkdirSync(path.join(cwd, 'dist'));
  const script = 'scripts/cloudflare-environment.mjs';
  copyFileSync(new URL(`../${script}`, import.meta.url), path.join(cwd, script));
  const run = (...args) => spawnSync(process.execPath, args, {
    cwd, encoding: 'utf8',
    env: { HOME: cwd, WRANGLER_SEND_METRICS: 'false', WRANGLER_HIDE_BANNER: 'true' },
  });
  assert.equal(run(script, 'dev', '--local', '--unified', '--archive').status, 1);
  assert.equal(run(script, 'dev', '--local', '--unified').status, 0);
  assert.equal(run(script, 'dev', '--local', '--unified', '--check').status, 0);
  const unifiedFile = path.join(cwd, '.generated/wrangler-unified.dev.json');
  assert.equal(statSync(unifiedFile).mode & 0o077, 0);
  const wrangler = fileURLToPath(import.meta.resolve('wrangler'));
  const parsed = run('-e', `
    const {unstable_readConfig} = require(process.argv[1]);
    const parsed = unstable_readConfig({config: process.argv[2]});
    const assert = require("node:assert/strict");
    assert.equal(parsed.main, require("node:path").resolve("worker/unified.ts"));
    assert.equal(parsed.services?.length ?? 0, 0);
    assert.equal(parsed.assets.binding, "ASSETS");
  `, wrangler, unifiedFile);
  assert.equal(parsed.status, 0, parsed.stderr);
});
