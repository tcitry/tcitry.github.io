import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildBackendConfig, buildUnifiedConfig, createLocalRegistry, assertBackendConfig, assertUnifiedConfig,
} from './cloudflare-environment.mjs';
import { verifySessions } from '../tests/fixtures/cloudflare-session.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const generated = join(root, '.generated');
await mkdir(generated, { recursive: true });
const dir = await mkdtemp(join(generated, 'backend-test-'));
const flags = {
  WRANGLER_SEND_METRICS: 'false', WRANGLER_LOG_PATH: join(generated, 'backend-check.log'),
  CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: 'false', CI: '1'
};
Object.assign(process.env, flags);
const cli = (script, args) => execFileSync(process.execPath, [join(root, 'node_modules', script), ...args], {
  cwd: dir, env: { ...flags, PATH: process.env.PATH, HOME: process.env.HOME }, stdio: 'inherit',
});
const registry = createLocalRegistry();
const stages = Object.keys(registry);
const workers = [];

try {
  const { createTestHarness } = await import('wrangler');
  for (const stage of stages) {
    const config = buildBackendConfig(stage, registry);
    assertBackendConfig(config, stage, registry);
    // The temporary config sits one level deeper than CLI-generated configs.
    config.main = relative(dir, join(root, 'worker/backend.ts'));
    config.d1_databases[0].migrations_dir = relative(dir, join(root, 'migrations'));
    const configPath = join(dir, stage + '.json');
    await writeFile(configPath, JSON.stringify(config), { flag: 'wx', mode: 0o600 });
    if (stage === 'dev') {
      cli('wrangler/bin/wrangler.js', ['types', '../backend-types.d.ts', '--strict-vars=false', '--config', configPath]);
      cli('typescript/bin/tsc', ['-p', '../../worker/tsconfig.backend.json']);
      cli('typescript/bin/tsc', ['-p', '../../worker/tsconfig.unified.json']);
    }
    const unified = buildUnifiedConfig(stage, registry);
    assertUnifiedConfig(unified, stage, registry);
    const unifiedAssetsDir = join(dir, 'assets-' + stage);
    await mkdir(unifiedAssetsDir, { recursive: true });
    const unifiedConfigPath = join(dir, stage + '-unified.json');
    await writeFile(unifiedConfigPath, JSON.stringify({
      ...unified,
      main: relative(dir, join(root, 'worker/unified.ts')),
      d1_databases: [{ ...unified.d1_databases[0], migrations_dir: relative(dir, join(root, 'migrations')) }],
      assets: { ...unified.assets, directory: relative(dir, unifiedAssetsDir) },
    }), { flag: 'wx', mode: 0o600 });
    const { unstable_readConfig } = await import('wrangler');
    const parsedUnified = unstable_readConfig({ config: unifiedConfigPath });
    assert.equal(parsedUnified.name, registry[stage].worker);
    assert.equal(parsedUnified.services?.length ?? 0, 0);
    const out = join(dir, 'bundle-' + stage);
    cli('wrangler/bin/wrangler.js', ['deploy', '--dry-run', '--config', configPath, '--outdir', out]);
    workers.push({configPath, prebuiltWorkerDir: out});
  }

  const harness = createTestHarness({ root: dir, workers });
  const instance = { name: 'same-test-key' };
  const classes = ['REALTIME', 'CHAT'];
  const health = '/api/v1/health';
  async function verifyPersistence(upgraded) {
    for (const stage of stages) {
      const worker = harness.getWorker(registry[stage].worker);
      const env = await worker.getEnv();
      const response = await worker.fetch(health);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('x-test-build'), upgraded && stage === 'dev' ? '2' : null);
      assert.equal(await env.DB.prepare('SELECT stage FROM backend_environment').first('stage'), stage);
      assert.equal(await (await env.ATTACHMENTS.get('fixture')).text(), stage);
      assert.ok(!('ARCHIVES' in env));
      for (const name of classes) {
        const storage = await worker.getDurableObjectStorage(name, instance);
        assert.deepEqual(await storage.exec('SELECT marker FROM fixture'), [{ marker: stage + name }]);
      }
    }
  }
  try {
    await harness.listen();
    for (const stage of stages) {
      const worker = harness.getWorker(registry[stage].worker);
      const env = await worker.getEnv();
      assert.equal(env.APP_ENV, stage);
      assert.equal((await worker.fetch(health)).status, 503);
      await worker.applyD1Migrations('DB');
      await worker.applyD1Migrations('DB');
      assert.equal((await worker.fetch(health)).status, 503);
      await env.DB.prepare('INSERT INTO backend_environment(id,stage) VALUES(1,?)').bind(stage).run();
      assert.equal((await worker.fetch(health)).status, 200);
      assert.equal((await worker.fetch(health, {method:'HEAD'})).status, 200);
      for (const stmt of ["UPDATE backend_environment SET stage='production'", 'DELETE FROM backend_environment',
        "INSERT OR REPLACE INTO backend_environment VALUES(1,'dev')"]) {
        await assert.rejects(env.DB.prepare(stmt).run(), /Database stage/);
      }
      for (const path of ['/api/chat','/api/internal/retrieve','/api/v1/reader/bookmarks',
        '/email/unsubscribe','/api/v1/health?token=synthetic-only','/unknown']) {
        const response = await worker.fetch(path, { headers: {
          authorization: 'Bearer synthetic-only', 'x-request-id': 'synthetic-only',
        } });
        assert.equal(response.status, 404);
        assert.match(response.headers.get('x-request-id'), /^[0-9a-f-]{36}$/);
        assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
        assert.match(response.headers.get('cache-control'), /no-store/);
        assert.doesNotMatch(await response.text(), /synthetic-only/);
      }
      assert.equal((await worker.fetch(health, { method:'POST', body:'synthetic-only' })).status, 404);
      assert.equal((await worker.scheduled({ cron: '*/5 * * * *' })).outcome, 'ok');
      assert.equal(await env.ATTACHMENTS.get('fixture'), null);
      await env.ATTACHMENTS.put('fixture', stage);
      for (const name of classes) {
        const stub = env[name].getByName(instance.name);
        assert.equal((await stub.fetch('https://example.invalid/')).status, 404);
        const storage = await worker.getDurableObjectStorage(name, instance);
        await storage.exec('CREATE TABLE fixture (marker TEXT NOT NULL)');
        await storage.exec('INSERT INTO fixture VALUES (?)', stage + name);
        await worker.evictDurableObject(name, instance);
      }
    }
    await verifyPersistence(false);
    const logs = JSON.stringify(harness.getLogs());
    assert.ok(logs.includes('NOT_FOUND'), 'worker logs were not captured');
    assert.ok(!logs.includes('synthetic-only'), 'test data appeared in worker logs');
    // Simulate a bad version, a compatible update, then restoring the original code.
    const updateDev = first => harness.update({ root: dir, workers: [first, ...workers.slice(1)] });
    await updateDev({ ...workers[0], vars: { APP_ENV: 'preview' } });
    assert.equal((await harness.getWorker(registry.dev.worker).fetch(health)).status, 503);
    const upgraded = join(dir, 'upgrade.ts');
    await writeFile(upgraded, `
      import backend from '../../worker/backend.ts';
      import { exerciseOperation } from '../../tests/fixtures/cloudflare-operation.ts';
      export { RealtimeRoom, ChatSession } from '../../worker/backend.ts';
      export default { ...backend, async fetch(request, env) {
        // Only the synthetic upgrade build exposes this local queue probe.
        if (new URL(request.url).pathname === '/test-queue') {
          await exerciseOperation(env.DB);
          let retries = 0;
          await backend.queue({ messages: [{}], retryAll() { retries++; } },env);
          return new Response(String(retries));
        }
        const response = await backend.fetch(request, env);
        response.headers.set('x-test-build', '2');
        return response;
      } };
    `, { flag: 'wx' });
    const upgradeConfig = buildBackendConfig('dev', registry);
    upgradeConfig.main = './upgrade.ts';
    upgradeConfig.d1_databases[0].migrations_dir = '../../migrations';
    const configPath = join(dir, 'upgrade.json');
    await writeFile(configPath, JSON.stringify(upgradeConfig), { flag: 'wx' });
    await updateDev({ configPath });
    await verifyPersistence(true);
    assert.equal(await (await harness.getWorker(registry.dev.worker).fetch('/test-queue')).text(), '1');
    for (const stage of ['preview', 'production']) {
      const { DB } = await harness.getWorker(registry[stage].worker).getEnv();
      assert.equal(await DB.prepare('SELECT count(*) AS n FROM outbox').first('n'), 0);
    }
    await updateDev(workers[0]);
    await verifyPersistence(false);
    assert.equal((await harness.getWorker(registry.dev.worker).fetch('/test-queue')).status, 404);
    await verifySessions(harness, workers, registry, dir);
    console.log('Isolated backend checks passed for all three simulated environments.');
  } finally {
    await harness.close();
  }
} finally {
  await rm(dir, { recursive: true, force: true, maxRetries: 3 });
}
