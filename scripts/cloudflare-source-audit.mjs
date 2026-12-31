import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv, promisify } from 'node:util';
import { assertProductionDeployKey, PRODUCTION_CONVEX_URL, readProductionReaderConfig } from './reader-config.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const run = promisify(execFile);
// Pin the source contracts independently of the remote listing. An omitted
// table is not evidence that it has zero rows. Tests compare this manifest
// against the local application and installed component schemas.
export const declared = {
  root: ['indexNow', 'consultationThreads', 'consultationMessages', 'assistantConversations', 'assistantRuns',
    'comments', 'commentStats', 'articleLikes', 'notifications', 'commentLikes', 'commentImages', 'bookmarks',
    'readingMarks', 'readingProgress', 'privateNotes', 'textAnnotations', 'emailPreferences', 'emailSendLog',
    'emailThreadThrottle'],
  agent: ['threads', 'messages', 'streamingMessages', 'streamDeltas', 'memories', 'files', 'apiKeys',
    ...[128, 256, 512, 768, 1024, 1408, 1536, 2048, 2560, 3072, 4096].map(n => 'embeddings_' + n)],
  rateLimiter: ['rateLimits'],
};
// Cutover control tables are optional on older deployments/archives and are not
// projected as business data. They are still audited when present.
export const optionalControl = {
  root: ['migrationBarrier'],
};
const metrics = ['rows', 'jsonBytes', 'largestRow', 'fileBytes', 'largestFile', 'pending', 'running',
  'deleted', 'imported', 'sent', 'queued', 'unknownDelivery'];
const system = ['_storage', '_scheduled_functions'];

// Executed by the CLI's read-only query sandbox, never a mutation or action.
// Do not return records, owner information, file names, exception text or tokens.
export async function summarizePage(ctx, name, cursor) {
  const db = name.startsWith('_') ? ctx.db.system : ctx.db;
  const result = await db.query(name).paginate({ cursor, numItems: 400, maximumBytesRead: 1_500_000 });
  // SplitRequired may describe an incomplete range even with a valid cursor.
  // Never count that page or accept its continuation as proof of completeness.
  if (result.pageStatus != null && result.pageStatus !== 'SplitRecommended') throw Error('incomplete page');
  if (typeof result.isDone !== 'boolean' || (!result.isDone &&
      (typeof result.continueCursor !== 'string' || !result.continueCursor))) throw Error('invalid pagination');
  const encode = new TextEncoder();
  const counts = { rows: result.page.length, jsonBytes: 0, largestRow: 0, fileBytes: 0, largestFile: 0,
    pending: 0, running: 0, deleted: 0, imported: 0, sent: 0, queued: 0, unknownDelivery: 0 };
  for (const row of result.page) {
    const bytes = encode.encode(JSON.stringify(row, (_, v) => typeof v === 'bigint' ? String(v) : v)).length;
    counts.jsonBytes += bytes;
    counts.largestRow = Math.max(counts.largestRow, bytes);
    if (name === '_storage') {
      if (!Number.isSafeInteger(row.size) || row.size < 0) throw Error('invalid aggregate');
      counts.fileBytes += row.size;
      counts.largestFile = Math.max(counts.largestFile, row.size);
    }
    if (row.deletedAt !== undefined) counts.deleted++;
    if (row.importSource !== undefined) counts.imported++;
    if (name === 'emailSendLog') {
      if (row.status === 'sent') counts.sent++;
      else if (row.status === 'queued') counts.queued++;
      else if (row.status !== 'skipped') counts.unknownDelivery++;
    }
    if (name === '_scheduled_functions') {
      if (!['pending', 'inProgress', 'success', 'failed', 'canceled'].includes(row.state?.kind)) throw Error('unknown task state');
      if (row.state?.kind === 'pending') counts.pending++;
      if (row.state?.kind === 'inProgress') counts.running++;
    }
    if (name === 'assistantRuns') {
      if (!['queued', 'running', 'completed', 'failed', 'canceled'].includes(row.status)) throw Error('unknown run state');
      if (row.status === 'queued') counts.pending++;
      if (row.status === 'running') counts.running++;
    }
  }
  return { counts, next: result.isDone ? null : result.continueCursor };
}

export async function scan(name, getPage) {
  const total = Object.fromEntries(metrics.map(k => [k, 0]));
  const seen = new Set();
  let cursor = null;
  do {
    if (seen.has(cursor) || seen.size >= 500) throw Error('pagination did not finish');
    seen.add(cursor);
    const { counts, next } = await getPage(name, cursor);
    for (const key of metrics) {
      if (!Number.isSafeInteger(counts[key]) || counts[key] < 0) throw Error('invalid aggregate');
      total[key] = key.startsWith('largest') ? Math.max(total[key], counts[key]) : total[key] + counts[key];
      if (!Number.isSafeInteger(total[key])) throw Error('aggregate overflow');
    }
    if (next !== null && (typeof next !== 'string' || !next)) throw Error('invalid cursor');
    cursor = next;
  } while (cursor !== null);
  return Object.fromEntries(Object.entries(total).filter(([key, v]) => v || key === 'rows'));
}

async function main() {
  if (process.argv.length !== 3 || process.argv[2] !== '--production-read-only') throw Error();
  const file = resolve(root, '.env.production.local');
  const env = parseEnv(await readFile(file, 'utf8'));
  const cfg = readProductionReaderConfig(env);
  assertProductionDeployKey(env, cfg);
  if (cfg.convexUrl !== PRODUCTION_CONVEX_URL) throw Error();
  const startedAt = new Date().toISOString();
  async function cli(group, args) {
    const component = group === 'root' ? [] : ['--component', group];
    const {stdout} = await run(process.execPath,
      ['node_modules/convex/bin/main.js', ...args, ...component, '--env-file', file],
      { cwd: root, timeout: 60_000, env: { PATH: process.env.PATH, HOME: process.env.HOME,
        CI: '1', CONVEX_DISABLE_TELEMETRY: '1', NO_COLOR: '1',
        ...Object.fromEntries(Object.entries(process.env).filter(([key]) =>
          /^(?:HTTPS?_PROXY|NO_PROXY|NODE_EXTRA_CA_CERTS|NODE_USE_ENV_PROXY|SSL_CERT_FILE)$/i.test(key))) } });
    return stdout.trim();
  }
  const result = await auditTables(cli);
  if (result.reviewRequired) process.exitCode = 1;
  console.log(JSON.stringify({ startedAt, endedAt: new Date().toISOString(), ...result }, null, 2));
}

export async function auditTables(cli) {
  const jobs = [];
  const report = {};
  for (const [group, expected] of Object.entries(declared)) {
    const names = (await cli(group, ['data'])).split(/\s+/).filter(Boolean);
    const listed = new Set(names);
    if (listed.size !== names.length || names.some(t => !/^[a-zA-Z][a-zA-Z0-9_]*$/.test(t))) {
      throw Error('invalid table inventory');
    }
    for (const table of expected) {
      if (!listed.has(table)) report[group + '.' + table] = { incomplete: true, notListed: true };
    }
    const control = optionalControl[group] ?? [];
    for (const table of [...names, ...system]) {
      jobs.push({group, table, undeclared: !expected.includes(table) && !control.includes(table) && !system.includes(table)});
    }
  }
  async function consume() {
    while (jobs.length) {
      const {group, table, undeclared} = jobs.shift();
      const key = group + '.' + table;
      try {
        report[key] = await scan(table, async (name, cursor) => {
          const query = 'return await (' + summarizePage.toString() + ')(ctx, ' + JSON.stringify(name) + ', ' + JSON.stringify(cursor) + ');';
          return JSON.parse(await cli(group, ['run', '--inline-query', query]));
        });
      } catch {
        report[key] = { incomplete: true };
      }
      // Retain legacy counts even when the current source no longer uses a table.
      if (undeclared) report[key].undeclared = true;
    }
  }
  await Promise.all([consume(), consume(), consume()]);
  return {
    estimatesOnly: true,
    reviewRequired: Object.values(report).some(entry => entry.incomplete || entry.undeclared),
    tables: Object.fromEntries(Object.entries(report).sort(([a],[b]) => a.localeCompare(b))),
  };
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  main().catch(() => {
    console.error('Read-only inventory unavailable. Verify production configuration and CLI access. No data printed.');
    process.exitCode = 1;
  });
}
