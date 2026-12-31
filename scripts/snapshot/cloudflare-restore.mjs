// Isolated local workerd recovery & verification for Cloudflare-native snapshots.
// Never connects to production, never enables outbound email/queues/AI, never mutates live resources.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CLOUDFLARE_D1_TABLES,
  canonicalJson,
  digestTable,
  sha256Hex,
  verifyBundleIntegrity,
} from './cloudflare-backup.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));

async function loadAttachmentHelpers() {
  const { build } = await import('esbuild');
  const bundled = await build({
    absWorkingDir: root,
    entryPoints: ['worker/lib/attachment-access.ts'],
    platform: 'node',
    format: 'esm',
    bundle: true,
    write: false,
  });
  return import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].contents).toString('base64'));
}

const RESTORE_ORDER = [
  'd1_migrations',
  'backend_environment',
  'import_checkpoint',
  'social_runtime',
  'social_import_batches',
  'social_pending',
  'email_runtime',
  'email_unsubscribe_inbox',
  'email_unsubscribe_progress',
  'index_now',
  'identity_map',
  'legacy_identities',
  'rate_limit_policies',
  'rate_limits',
  'rate_limit_charges',
  'operation_receipts',
  'outbox',
  'outbox_reviews',
  'bookmarks',
  'reading_marks',
  'reading_progress',
  'text_annotations',
  'private_notes',
  'comments',
  'comment_stats',
  'article_likes',
  'comment_likes',
  'consultation_threads',
  'consultation_messages',
  'comment_images',
  'attachment_sources',
  'attachment_uploads',
  'notifications',
  'email_preferences',
  'email_reply_versions',
  'email_send_log',
  'email_thread_throttle',
  'assistant_conversations',
  'assistant_runs',
  'chat_directory',
];

async function restoreRawTables(db, tables) {
  // import_checkpoint is created by the initial import script rather than migrations/0001-0011.
  await db.prepare(`CREATE TABLE IF NOT EXISTS import_checkpoint (
    id INTEGER PRIMARY KEY CHECK (id=1),
    batch TEXT NOT NULL,
    source_hash TEXT NOT NULL,
    manifest_hash TEXT NOT NULL,
    batches INTEGER NOT NULL CHECK (batches>=1),
    completed INTEGER NOT NULL CHECK (completed BETWEEN 1 AND batches)
  ) STRICT`).run();
  // Capture trigger definitions before temporarily dropping them so raw snapshot
  // rows (already-charged rate limits, purged chat directories, historical social
  // rows) restore verbatim without double-firing side-effect triggers.
  const triggerRows = (await db.prepare(
    "SELECT name, sql FROM sqlite_master WHERE type='trigger' AND sql IS NOT NULL ORDER BY name"
  ).all()).results ?? [];
  for (const trig of triggerRows) {
    await db.prepare(`DROP TRIGGER IF EXISTS "${trig.name}"`).run();
  }
  const activeRunPatches = [];
  try {
    for (const table of RESTORE_ORDER) {
      let rows = tables[table] ?? [];
      if (table === 'd1_migrations' || table === 'rate_limit_policies') {
        await db.prepare(`DELETE FROM "${table}"`).run();
      }
      if (!rows.length) continue;
      if (table === 'comments') {
        // Insert parent comments before replies to satisfy self-referencing FK.
        const roots = rows.filter(r => r.parent_id === null || r.parent_id === undefined);
        const replies = rows.filter(r => r.parent_id !== null && r.parent_id !== undefined);
        rows = [...roots, ...replies];
      }
      if (table === 'assistant_conversations') {
        // Defer active_run_id FK until assistant_runs are inserted.
        rows = rows.map(r => {
          if (r.active_run_id !== null && r.active_run_id !== undefined) {
            activeRunPatches.push([r.active_run_id, r.id]);
            return { ...r, active_run_id: null };
          }
          return r;
        });
      }
      const colInfo = (await db.prepare(`PRAGMA table_info(${table})`).all()).results ?? [];
      const columns = colInfo.length ? colInfo.map(c => c.name) : Object.keys(rows[0]);
      assert.ok(columns.length > 0, `NO_COLUMNS:${table}`);
      const placeholders = columns.map(() => '?').join(',');
      const sql = `INSERT INTO "${table}" (${columns.map(c => `"${c}"`).join(',')}) VALUES (${placeholders})`;
      const stmts = rows.map(row => db.prepare(sql).bind(...columns.map(c => (row[c] === undefined ? null : row[c]))));
      for (let i = 0; i < stmts.length; i += 40) {
        await db.batch(stmts.slice(i, i + 40));
      }
    }
    for (const [runId, convId] of activeRunPatches) {
      await db.prepare('UPDATE assistant_conversations SET active_run_id=? WHERE id=?').bind(runId, convId).run();
    }
  } finally {
    for (const trig of triggerRows) {
      await db.prepare(trig.sql).run();
    }
  }
  const restoredTriggers = (await db.prepare(
    "SELECT count(*) AS n FROM sqlite_master WHERE type='trigger' AND sql IS NOT NULL"
  ).first()).n;
  assert.equal(restoredTriggers, triggerRows.length, 'Trigger count mismatch after restore');
  const fkViolations = (await db.prepare('PRAGMA foreign_key_check').all()).results ?? [];
  assert.equal(fkViolations.length, 0, `Foreign key check failed (${fkViolations.length} violations)`);
}

async function verifyAllTables(db, bundle) {
  const tableResults = {};
  for (const table of CLOUDFLARE_D1_TABLES) {
    const actualRows = (await db.prepare(`SELECT * FROM "${table}"`).all()).results ?? [];
    const expectedRows = bundle.d1.tables[table];
    const actualDigest = digestTable(table, actualRows);
    const expectedDigest = bundle.d1.tableDigests[table];
    const match = actualDigest === expectedDigest && actualRows.length === expectedRows.length;
    tableResults[table] = {
      source: expectedRows.length,
      restored: actualRows.length,
      missing: match ? 0 : Math.max(expectedRows.length - actualRows.length, 0),
      extra: match ? 0 : Math.max(actualRows.length - expectedRows.length, 0),
      changed: actualDigest === expectedDigest ? 0 : 1,
    };
    assert.ok(match, `RESTORE_TABLE_MISMATCH:${table}`);
  }
  return tableResults;
}

async function verifySocialTotals(db) {
  const commentCounts = (await db.prepare(
    "SELECT pathname, count(*) AS total FROM comments WHERE deleted_at IS NULL GROUP BY pathname"
  ).all()).results ?? [];
  for (const row of commentCounts) {
    const stat = await db.prepare('SELECT comment_count FROM comment_stats WHERE pathname=?').bind(row.pathname).first();
    if (stat) {
      assert.equal(stat.comment_count, row.total, 'COMMENT_STATS_MISMATCH');
    }
  }
  const knownOwners = new Set([
    ...((await db.prepare('SELECT owner FROM identity_map').all()).results ?? []).map(r => r.owner),
    ...((await db.prepare('SELECT owner FROM legacy_identities').all()).results ?? []).map(r => r.owner),
  ]);
  for (const table of ['comments', 'bookmarks', 'assistant_conversations']) {
    const owners = (await db.prepare(`SELECT DISTINCT owner FROM "${table}"`).all()).results ?? [];
    for (const { owner } of owners) assert.ok(knownOwners.has(owner), `UNMAPPED_OWNER:${table}`);
  }
  return {
    verifiedArticleCommentStats: commentCounts.length,
    knownOwners: knownOwners.size,
  };
}

export async function restoreCloudflareBundle(workDir, bundle, {
  runBehavioralChecks = true,
  foreignOwnerProbe = 'https://issuer.invalid|unauthorized_probe_user',
} = {}) {
  const start = Date.now();
  verifyBundleIntegrity(bundle);
  assert.equal(bundle.durableObjects.classification.orphanCount, 0, 'ORPHAN_DO_PRESENT');

  const dir = await mkdtemp(join(workDir, 'cf-restore-'));
  const prevMetrics = process.env.WRANGLER_SEND_METRICS;
  const prevLog = process.env.WRANGLER_LOG_PATH;
  const prevEnv = process.env.CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV;
  process.env.WRANGLER_SEND_METRICS = 'false';
  process.env.WRANGLER_LOG_PATH = join(dir, 'restore.log');
  process.env.CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV = 'false';

  let harness;
  try {
    const { createTestHarness } = await import('wrangler');
    const configPath = join(dir, 'wrangler.restore.json');
    const inspectorMain = relative(dir, join(root, 'scripts/snapshot/cf-do-inspector.ts'));
    const migrationsDir = relative(dir, join(root, 'migrations'));
    const inspectorToken = randomBytes(32).toString('hex');
    await writeFile(configPath, JSON.stringify({
      name: 'cf-isolated-restore',
      main: inspectorMain,
      account_id: 'local-dry-run-only',
      compatibility_date: '2026-09-07',
      compatibility_flags: ['nodejs_compat', 'global_fetch_strictly_public'],
      workers_dev: false,
      preview_urls: false,
      routes: [],
      send_metrics: false,
      vars: {
        APP_ENV: bundle.stage,
        SITE_ORIGIN: bundle.stage === 'production' ? 'https://yindongliang.com' : 'https://isolated-restore.example.invalid',
        BACKEND_READS_ENABLED: 'true',
        BACKEND_WRITES_ENABLED: bundle.stage === 'dev' ? 'true' : 'false',
        SIDE_EFFECTS_ENABLED: 'false',
        CLOUDFLARE_EMAIL_ENABLED: 'false',
        CHAT_TARGET: bundle.stage === 'dev' ? 'isolated-v1' : 'cloudflare',
        ...(bundle.stage === 'dev' ? { BOOKMARK_PILOT: 'isolated-v1' } : { EMAIL_TARGET: 'cloudflare' }),
        OFFLINE_EXPORT_TOKEN: inspectorToken,
      },
      d1_databases: [{
        binding: 'DB',
        database_name: 'isolated-restore-db',
        database_id: '00000000-0000-4000-8000-000000000099',
        migrations_dir: migrationsDir,
        remote: false,
      }],
      r2_buckets: [
        { binding: 'ATTACHMENTS', bucket_name: 'isolated-attachments', remote: false },
        { binding: 'CHAT_REFERENCES', bucket_name: 'isolated-references', remote: false },
      ],
      durable_objects: {
        bindings: [
          { name: 'REALTIME', class_name: 'RealtimeRoom' },
          { name: 'CHAT', class_name: 'ChatSession' },
        ],
      },
      migrations: [{ tag: 'v1', new_sqlite_classes: ['RealtimeRoom', 'ChatSession'] }],
    }), { flag: 'wx', mode: 0o600 });

    harness = createTestHarness({ root: dir, workers: [{ configPath }] });
    await harness.listen();
    const worker = harness.getWorker('cf-isolated-restore');
    await worker.applyD1Migrations('DB');
    const env = await worker.getEnv();

    // 1. Restore all 40 D1 tables verbatim and verify integrity.
    await restoreRawTables(env.DB, bundle.d1.tables);
    const tableResults = await verifyAllTables(env.DB, bundle);
    const socialSummary = await verifySocialTotals(env.DB);

    // 2. Restore R2 objects and verify byte-for-byte SHA-256.
    const r2Summary = { attachments: 0, attachmentBytes: 0, references: 0, referenceBytes: 0 };
    for (const [which, bindingName, countKey, bytesKey] of [
      ['attachments', 'ATTACHMENTS', 'attachments', 'attachmentBytes'],
      ['references', 'CHAT_REFERENCES', 'references', 'referenceBytes'],
    ]) {
      for (const obj of bundle.r2[which]) {
        const bytes = Buffer.from(obj.bodyBase64, 'base64');
        await env[bindingName].put(obj.key, bytes, { httpMetadata: { contentType: obj.contentType } });
        const reread = await env[bindingName].get(obj.key);
        assert.ok(reread, `R2_REREAD_MISSING:${which}`);
        const buf = Buffer.from(await reread.arrayBuffer());
        assert.equal(sha256Hex(buf), obj.sha256, `R2_DIGEST_MISMATCH:${which}`);
        r2Summary[countKey]++;
        r2Summary[bytesKey] += buf.length;
      }
    }

    // 3. Restore DO ChatSession & RealtimeRoom objects via HTTP token bridge so no
    // RPC proxy stubs linger across worker.evictDurableObject().
    const callInspector = async (pathname, payload) => {
      const response = await worker.fetch(pathname, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-offline-export-token': inspectorToken },
        body: JSON.stringify(payload),
      });
      assert.equal(response.status, 200, `INSPECTOR_FAILED:${pathname}:${response.status}`);
      return response.json();
    };
    let restoredChats = 0;
    let verifiedTurns = 0;
    for (const session of bundle.durableObjects.chatSessions) {
      const id = session.header.id;
      await callInspector('/restore-chat', { id, header: session.header, turns: session.turns ?? [] });
      await worker.evictDurableObject('CHAT', { name: id });
      const check = await callInspector('/export-chat', { id });
      assert.equal(check.exists, true);
      assert.equal(canonicalJson(check.header), canonicalJson(session.header), 'DO_HEADER_MISMATCH');
      assert.equal(canonicalJson(check.turns), canonicalJson(session.turns ?? []), 'DO_TURNS_MISMATCH');
      restoredChats++;
      verifiedTurns += check.turns.length;
    }

    let restoredRooms = 0;
    for (const room of bundle.durableObjects.realtimeRooms) {
      const name = room.name ?? room.objectId;
      await callInspector('/restore-room', { id: name, version: room.version, attempts: room.attempts });
      await worker.evictDurableObject('REALTIME', { name });
      const check = await callInspector('/export-room', { id: name });
      assert.equal(check.version, room.version, 'ROOM_VERSION_MISMATCH');
      restoredRooms++;
    }

    // 4. Optional behavioral checks (isolated, zero external side effects).
    const behavioral = {
      unknownDoReadOnly: false,
      attachmentsVerified: 0,
      attachmentsForeignDenied: 0,
      chatReadsVerified: 0,
      chatMessagesVerified: 0,
      chatFollowUpVerified: 0,
      deletedChatsBlocked: 0,
      realtimeResyncVerified: false,
      externalDeliveries: 0,
    };

    if (runBehavioralChecks) {
      // Unknown DO ID must report exists:false without creating empty state.
      const unknown = await callInspector('/export-chat', { id: 'never-existed-probe-' + sha256Hex(bundle.digest).slice(0, 12) });
      assert.equal(unknown.exists, false);
      behavioral.unknownDoReadOnly = true;

      // Attachment authorization checks.
      if (bundle.d1.tables.comment_images.length || bundle.d1.tables.consultation_messages.length) {
        const { readAttachment } = await loadAttachmentHelpers();
        const commentMap = new Map(bundle.d1.tables.comments.map(c => [c.id, c]));
        for (const img of bundle.d1.tables.comment_images) {
          if (!img.comment_id) continue;
          const comment = commentMap.get(img.comment_id);
          const ownerRes = await readAttachment(env.DB, env.ATTACHMENTS, { owner: img.owner, expiresAt: Number.MAX_SAFE_INTEGER }, 'comment', img.id);
          const expectDeleted = comment && comment.deleted_at !== null && comment.deleted_at !== undefined;
          assert.equal(ownerRes.status, expectDeleted ? 404 : 200);
          await ownerRes.arrayBuffer();
          behavioral.attachmentsVerified++;
        }
        for (const msg of bundle.d1.tables.consultation_messages) {
          const ids = JSON.parse(msg.image_ids || '[]');
          for (const imgId of ids) {
            const ownerRes = await readAttachment(env.DB, env.ATTACHMENTS, { owner: msg.sender_identity, expiresAt: Number.MAX_SAFE_INTEGER }, 'consultation', imgId);
            assert.equal(ownerRes.status, 200);
            await ownerRes.arrayBuffer();
            const denyRes = await readAttachment(env.DB, env.ATTACHMENTS, { owner: foreignOwnerProbe, expiresAt: Number.MAX_SAFE_INTEGER }, 'consultation', imgId);
            assert.equal(denyRes.status, 404);
            behavioral.attachmentsVerified++;
            behavioral.attachmentsForeignDenied++;
          }
        }
      }

      // Active ChatSession reads & deleted session denial via real command().
      const dirMap = new Map(bundle.d1.tables.chat_directory.map(r => [r.conversation_id, r]));
      for (const session of bundle.durableObjects.chatSessions) {
        const { id, owner, threadId, title, updatedAt, version, manifest } = session.header;
        const binding = { id, owner, threadId, title, updatedAt, version, manifest: manifest ?? null, expiresAt: Date.now() + 60_000 };
        const dir = dirMap.get(id);
        if (dir?.deleted_at !== null && dir?.deleted_at !== undefined) {
          const denied = await callInspector('/command-chat', { id, binding, action: 'getConversation', input: { conversationId: id } });
          assert.equal(denied.ok, false);
          assert.equal(denied.code, 'NOT_FOUND');
          behavioral.deletedChatsBlocked++;
        } else {
          const read = await callInspector('/command-chat', { id, binding, action: 'getConversation', input: { conversationId: id } });
          assert.equal(read.ok, true);
          assert.equal(read.data.id, id);
          const listRes = await callInspector('/command-chat', {
            id, binding, action: 'listThreadMessages', input: { conversationId: id, limit: 10 },
          });
          assert.equal(listRes.ok, true);
          assert.equal(listRes.data.page.length, Math.min((session.turns ?? []).length, 10));
          behavioral.chatMessagesVerified += listRes.data.page.length;
          const foreign = await callInspector('/command-chat', { id, binding: { ...binding, owner: foreignOwnerProbe }, action: 'getConversation', input: { conversationId: id } });
          assert.equal(foreign.ok, false);
          if (bundle.stage === 'dev' && behavioral.chatFollowUpVerified === 0 && (session.turns ?? []).length > 0) {
            const followUp = await callInspector('/command-chat', {
              id, binding, action: 'sendMessage',
              input: { conversationId: id, requestId: 'req-restore-followup-01', prompt: 'Restore follow-up probe' },
            });
            assert.equal(followUp.ok, true, `FOLLOW_UP_FAILED:${followUp.code ?? 'UNKNOWN'}`);
            await worker.evictDurableObject('CHAT', { name: id }).catch(() => {});
            const after = await callInspector('/export-chat', { id });
            assert.ok(after.turns.length >= (session.turns ?? []).length + 1);
            assert.ok((after.header.version ?? 0) > (session.header.version ?? 0));
            behavioral.chatFollowUpVerified++;
          }
          behavioral.chatReadsVerified++;
        }
      }

      // RealtimeRoom disconnect/reconnect resync check on a dedicated synthetic key.
      const rtStub = env.REALTIME.getByName('resync-probe');
      assert.equal((await rtStub.fetch('https://internal.invalid/invalidate', { method: 'POST' })).status, 204);
      assert.equal((await rtStub.fetch('https://internal.invalid/invalidate', { method: 'POST' })).status, 204);
      const sse = await rtStub.fetch('https://internal.invalid/subscribe', {
        headers: { 'x-session-expires': String(Date.now() + 5000) },
      });
      assert.equal(sse.status, 200);
      const reader = sse.body.getReader();
      const firstChunk = new TextDecoder().decode((await reader.read()).value);
      await reader.cancel();
      assert.match(firstChunk, /"version":2/);
      behavioral.realtimeResyncVerified = true;
    }

    return {
      ok: true,
      bundleDigest: bundle.digest,
      stage: bundle.stage,
      rowCount: bundle.d1.rowCount,
      tableCount: CLOUDFLARE_D1_TABLES.length,
      tables: tableResults,
      foreignKeyViolations: 0,
      social: socialSummary,
      r2: r2Summary,
      durableObjects: { restoredChats, verifiedTurns, restoredRooms, orphanCount: 0 },
      outbox: bundle.outboxAudit,
      behavioral,
      elapsedMs: Date.now() - start,
    };
  } finally {
    await harness?.close();
    if (prevMetrics === undefined) delete process.env.WRANGLER_SEND_METRICS; else process.env.WRANGLER_SEND_METRICS = prevMetrics;
    if (prevLog === undefined) delete process.env.WRANGLER_LOG_PATH; else process.env.WRANGLER_LOG_PATH = prevLog;
    if (prevEnv === undefined) delete process.env.CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV; else process.env.CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV = prevEnv;
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function main() {
  const workDir = process.argv[2];
  if (!workDir) {
    console.error('Usage: node scripts/snapshot/cloudflare-restore.mjs <isolated-dir>');
    process.exitCode = 2;
    return;
  }
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const bundle = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const result = await restoreCloudflareBundle(workDir, bundle);
  process.stdout.write('RESULT ' + JSON.stringify(result) + '\n');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch(error => {
    console.error(error?.message ?? 'RESTORE_FAILED');
    process.exitCode = 1;
  });
}
