// Local workerd bindings only. No route, login, production config or runtime
// business handlers. The enclosing private volume is checked by verify.py.
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getPlatformProxy, unstable_splitSqlQuery } from 'wrangler';
import { recoverGeneration } from './recover.mjs';

async function initialize(db) {
  const tables = await db.prepare("SELECT name FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' " +
    "AND name NOT IN ('_cf_KV','_cf_METADATA') LIMIT 1").first();
  if (tables) return; // Exact schema and stage checked by restoreApplication.
  const statements = [];
  for (const name of ['0001_environment', '0002_application', '0003_identity',
    '0004_outbox', '0005_rate_limits', '0006_operation_receipts']) {
    const sql = await readFile(new URL('../../migrations/' + name + '.sql', import.meta.url), 'utf8');
    for (const statement of unstable_splitSqlQuery(sql)) statements.push(db.prepare(statement));
  }
  statements.push(db.prepare("INSERT INTO backend_environment VALUES(1,'dev')"));
  await db.batch(statements);
}

export async function localRecovery(directory, payload, verifyOnly) {
  const runtime = await mkdtemp(join(directory, 'runtime-'));
  const configPath = join(runtime, 'wrangler.json');
  await writeFile(configPath, JSON.stringify({
    name: 'isolated-archive', compatibility_date: '2026-09-07', workers_dev: false, send_metrics: false,
    preview_urls: false, account_id: 'offline-only',
    d1_databases: ['DB', 'APP'].map((binding, i) => ({
      binding, database_name: 'isolated-' + i, database_id: '00000000-0000-4000-8000-00000000000' + (1+i), remote: false,
    })),
    r2_buckets: [{ binding: 'FILES', bucket_name: 'isolated-files', remote: false }],
  }), { flag: 'wx', mode: 0o600 });
  const proxy = await getPlatformProxy({
    configPath, envFiles: [], remoteBindings: false, persist: { path: join(directory, 'state') },
  });
  try {
    if (!verifyOnly) await initialize(proxy.env.APP);
    return await recoverGeneration(proxy.env, payload, verifyOnly);
  } finally {
    await proxy.dispose();
  }
}
