// Local workerd bindings only. No route, login, production config or runtime
// business handlers. The enclosing private volume is checked by verify.py.
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getPlatformProxy, unstable_splitSqlQuery } from 'wrangler';
import { recoverGeneration } from './recover.mjs';
import { migrations } from './restore.mjs';
import { chatArchive, importChat } from './chat-import.mjs';
import { withArchiveChat } from './chat-runtime.mjs';

async function initialize(db) {
  const tables = await db.prepare("SELECT name FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' " +
    "AND name NOT IN ('_cf_KV','_cf_METADATA') LIMIT 1").first();
  if (tables) return; // Exact schema and stage checked by restoreApplication.
  const statements = [];
  for (const name of migrations) {
    const sql = await readFile(new URL('../../migrations/' + name, import.meta.url), 'utf8');
    for (const statement of unstable_splitSqlQuery(sql)) statements.push(db.prepare(statement));
  }
  statements.push(db.prepare("INSERT INTO backend_environment VALUES(1,'dev')"));
  await db.batch(statements);
}

export async function withLocalBindings(directory, exercise) {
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
    return await exercise(proxy.env);
  } finally {
    await proxy.dispose();
  }
}

export function localRecovery(directory, payload, verifyOnly) {
  return withLocalBindings(directory,async bindings=>{
    const db=bindings.APP;
    if (!verifyOnly) await initialize(db);
    if(payload.rebuildChat) {
      const {archive,checksum}=payload.rebuildChat;
      return await withArchiveChat(directory,bindings=>importChat(db,bindings,archive,checksum,'rebuild'));
    }
    const report=await recoverGeneration(bindings, payload, verifyOnly);
    const hasDirectory=await db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='chat_directory'").first();
    if(!hasDirectory) return report; // Sealed pre-chat generation.
    const {archive,audit}=chatArchive(payload.snapshot);
    const checked=await withArchiveChat(directory,bindings=>
      importChat(db,bindings,archive,archive.checksum,verifyOnly?'verify':'stage'));
    return {...report,chat:{...audit,...checked},privateChats:archive};
  });
}
