// Cloudflare-native read-only backup capture, watermark convergence checking,
// DO/outbox classification, and fail-closed incremental reconciliation.
// Never mutates production D1, DO, R2, Queues, or Workers.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const CLOUDFLARE_D1_TABLES = Object.freeze([
  'article_likes',
  'assistant_conversations',
  'assistant_runs',
  'attachment_sources',
  'attachment_uploads',
  'backend_environment',
  'bookmarks',
  'chat_directory',
  'comment_images',
  'comment_likes',
  'comment_stats',
  'comments',
  'consultation_messages',
  'consultation_threads',
  'd1_migrations',
  'email_preferences',
  'email_reply_versions',
  'email_runtime',
  'email_send_log',
  'email_thread_throttle',
  'email_unsubscribe_inbox',
  'email_unsubscribe_progress',
  'identity_map',
  'import_checkpoint',
  'index_now',
  'legacy_identities',
  'notifications',
  'operation_receipts',
  'outbox',
  'outbox_reviews',
  'private_notes',
  'rate_limit_charges',
  'rate_limit_policies',
  'rate_limits',
  'reading_marks',
  'reading_progress',
  'social_import_batches',
  'social_pending',
  'social_runtime',
  'text_annotations',
]);

// Primary key columns per table (stable ordering & delta key identity).
export const TABLE_PRIMARY_KEYS = Object.freeze({
  article_likes: ['id'],
  assistant_conversations: ['id'],
  assistant_runs: ['id'],
  attachment_sources: ['source_group', 'storage_id'],
  attachment_uploads: ['id'],
  backend_environment: ['id'],
  bookmarks: ['id'],
  chat_directory: ['conversation_id'],
  comment_images: ['id'],
  comment_likes: ['id'],
  comment_stats: ['id'],
  comments: ['id'],
  consultation_messages: ['id'],
  consultation_threads: ['id'],
  d1_migrations: ['id'],
  email_preferences: ['id'],
  email_reply_versions: ['owner'],
  email_runtime: ['id'],
  email_send_log: ['id'],
  email_thread_throttle: ['id'],
  email_unsubscribe_inbox: ['seq'],
  email_unsubscribe_progress: ['batch', 'destination'],
  identity_map: ['issuer', 'subject'],
  import_checkpoint: ['id'],
  index_now: ['id'],
  legacy_identities: ['owner'],
  notifications: ['id'],
  operation_receipts: ['owner', 'action', 'request_id'],
  outbox: ['id'],
  outbox_reviews: ['event_id', 'generation', 'action'],
  private_notes: ['id'],
  rate_limit_charges: ['name', 'owner', 'operation_id'],
  rate_limit_policies: ['name'],
  rate_limits: ['name', 'owner'],
  reading_marks: ['id'],
  reading_progress: ['id'],
  social_import_batches: ['batch'],
  social_pending: ['scope', 'target'],
  social_runtime: ['id'],
  text_annotations: ['id'],
});

const ALLOWED_TABLE_SET = new Set(CLOUDFLARE_D1_TABLES);
const DO_NOT_REPLAY_OUTBOX_STATUSES = new Set(['accepted', 'unknown', 'inflight']);
const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const ACCOUNT_RE = /^[a-f0-9]{32}$/i;

export function canonicalJson(value) {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
  }
  return JSON.stringify(value);
}

export function sha256Hex(input) {
  return createHash('sha256').update(input).digest('hex');
}

export function rowKey(table, row) {
  const pk = TABLE_PRIMARY_KEYS[table];
  if (!pk) throw new Error(`UNKNOWN_TABLE:${table}`);
  return JSON.stringify(pk.map(col => row[col]));
}

export function sortRows(table, rows) {
  return [...rows].sort((a, b) => {
    const ka = rowKey(table, a);
    const kb = rowKey(table, b);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
}

export function digestTable(table, rows) {
  const sorted = sortRows(table, rows);
  const hash = createHash('sha256');
  for (const row of sorted) {
    hash.update(canonicalJson(row) + '\n');
  }
  return hash.digest('hex');
}

function digestR2Manifest(items) {
  const sorted = [...items].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return sha256Hex(canonicalJson(sorted.map(({ key, size, sha256 }) => ({ key, size, sha256 }))));
}

function digestBundlePayload(payload) {
  return sha256Hex(canonicalJson({
    version: payload.version,
    format: payload.format,
    stage: payload.stage,
    worker: payload.worker,
    d1Id: payload.d1Id,
    d1: payload.d1,
    durableObjects: payload.durableObjects,
    r2: {
      attachments: payload.r2.attachments.map(({ key, size, sha256, contentType }) => ({ key, size, sha256, contentType })),
      references: payload.r2.references.map(({ key, size, sha256, contentType }) => ({ key, size, sha256, contentType })),
    },
    queues: payload.queues,
    watermarks: payload.watermarks,
  }));
}

export function verifyBundleIntegrity(bundle) {
  if (!bundle || bundle.version !== 1 || bundle.format !== 'cloudflare-native-snapshot') {
    throw new Error('INVALID_BUNDLE_FORMAT');
  }
  if (!bundle.d1?.tables || !bundle.d1?.tableDigests) throw new Error('INVALID_BUNDLE_D1');
  for (const table of CLOUDFLARE_D1_TABLES) {
    const rows = bundle.d1.tables[table];
    if (!Array.isArray(rows)) throw new Error(`MISSING_TABLE:${table}`);
    if (digestTable(table, rows) !== bundle.d1.tableDigests[table]) {
      throw new Error(`TABLE_DIGEST_MISMATCH:${table}`);
    }
  }
  const actualRowCount = CLOUDFLARE_D1_TABLES.reduce((sum, t) => sum + bundle.d1.tables[t].length, 0);
  if (actualRowCount !== bundle.d1.rowCount) throw new Error('ROW_COUNT_MISMATCH');

  for (const bucket of ['attachments', 'references']) {
    const items = bundle.r2?.[bucket];
    if (!Array.isArray(items)) throw new Error(`MISSING_R2_BUCKET:${bucket}`);
    for (const item of items) {
      if (typeof item.key !== 'string' || !item.key || typeof item.bodyBase64 !== 'string') {
        throw new Error('INVALID_R2_OBJECT');
      }
      const bytes = Buffer.from(item.bodyBase64, 'base64');
      if (bytes.length !== item.size || sha256Hex(bytes) !== item.sha256) {
        throw new Error('MISSING_R2_OBJECT');
      }
    }
  }

  const expectedDigest = digestBundlePayload(bundle);
  if (bundle.digest !== expectedDigest) throw new Error('BUNDLE_DIGEST_MISMATCH');
  return true;
}

function classifyOutbox(outboxRows = [], reviewRows = []) {
  const reviewedKeys = new Set(reviewRows.map(r => r.event_id));
  const counts = {};
  const doNotReplay = [];
  for (const row of outboxRows) {
    const status = String(row.status ?? 'unknown');
    counts[status] = (counts[status] ?? 0) + 1;
    if (DO_NOT_REPLAY_OUTBOX_STATUSES.has(status) || reviewedKeys.has(row.id)) {
      doNotReplay.push({ id: row.id, status, generation: row.generation ?? 0 });
    }
  }
  return { total: outboxRows.length, byStatus: counts, doNotReplay };
}

function classifyDurableObjects(chatDirectoryRows, chatInventory, chatSessions) {
  const activeIds = new Set();
  const pendingPurgeIds = new Set();
  const purgedIds = new Set();
  const knownIds = new Set();
  for (const row of chatDirectoryRows) {
    const id = row.conversation_id;
    knownIds.add(id);
    if (row.deleted_at === null || row.deleted_at === undefined) activeIds.add(id);
    else if (row.purged_at === null || row.purged_at === undefined) pendingPurgeIds.add(id);
    else purgedIds.add(id);
  }
  const inFlight = [];
  const sessionMap = new Map();
  for (const s of chatSessions) {
    const id = s?.header?.id;
    if (!id) continue;
    sessionMap.set(id, s);
    const lastTurn = s.turns?.at(-1);
    if (lastTurn && (lastTurn.status === 'queued' || lastTurn.status === 'running')) {
      inFlight.push({ id, turnId: lastTurn.id, status: lastTurn.status });
    }
  }
  const inventoryCount = chatInventory.filter(o => o.hasStoredData !== false).length;
  const orphanSessions = [...sessionMap.keys()].filter(id => !knownIds.has(id));
  return {
    directoryTotal: chatDirectoryRows.length,
    active: activeIds.size,
    pendingPurge: pendingPurgeIds.size,
    purged: purgedIds.size,
    inFlight: inFlight.length,
    inFlightIds: inFlight,
    inventoryWithData: inventoryCount,
    inventoryTotal: chatInventory.length,
    inspectedCount: sessionMap.size,
    orphanCount: orphanSessions.length,
    orphanIds: orphanSessions,
  };
}

function validateAdapterIdentity(adapter) {
  if (!adapter || typeof adapter.listTables !== 'function' || typeof adapter.readTable !== 'function') {
    throw new Error('MISSING_CREDENTIAL');
  }
  if (typeof adapter.stage !== 'string' || !['production', 'preview', 'dev'].includes(adapter.stage)) {
    throw new Error('INVALID_STAGE');
  }
  if (typeof adapter.worker !== 'string' || !adapter.worker) {
    throw new Error('MISSING_CREDENTIAL');
  }
}

export async function captureWatermarks(adapter) {
  const [d1Bookmark, tableNames, chatInventory, realtimeInventory, r2AttList, r2RefList, queues] = await Promise.all([
    adapter.getD1Bookmark(),
    adapter.listTables(),
    adapter.listDoObjects('CHAT'),
    adapter.listDoObjects('REALTIME'),
    adapter.listR2Objects('ATTACHMENTS'),
    adapter.listR2Objects('CHAT_REFERENCES'),
    adapter.getQueueMetadata(),
  ]);
  const counts = {};
  if (typeof adapter.countTables === 'function') {
    const allowed = tableNames.filter(n => ALLOWED_TABLE_SET.has(n));
    Object.assign(counts, await adapter.countTables(allowed));
  } else {
    for (const name of tableNames) {
      if (!ALLOWED_TABLE_SET.has(name)) continue;
      counts[name] = await adapter.countTable(name);
    }
  }
  const summary = await adapter.readWatermarkQueries();
  return {
    capturedAt: new Date().toISOString(),
    d1Bookmark,
    tableCounts: counts,
    chatDirectory: summary.chatDirectory,
    outbox: summary.outbox,
    emailUnsubscribeProgress: summary.emailUnsubscribeProgress,
    indexNow: summary.indexNow,
    operationReceipts: summary.operationReceipts,
    rateLimitCharges: summary.rateLimitCharges,
    r2AttachmentsManifest: digestR2Manifest(r2AttList.map(o => ({ key: o.key, size: o.size, sha256: o.etag ?? o.sha256 ?? '' }))),
    r2ReferencesManifest: digestR2Manifest(r2RefList.map(o => ({ key: o.key, size: o.size, sha256: o.etag ?? o.sha256 ?? '' }))),
    chatObjectCount: chatInventory.length,
    realtimeObjectCount: realtimeInventory.length,
    queues,
  };
}

function watermarksEqual(a, b) {
  return canonicalJson({
    d1Bookmark: a.d1Bookmark,
    tableCounts: a.tableCounts,
    chatDirectory: a.chatDirectory,
    outbox: a.outbox,
    emailUnsubscribeProgress: a.emailUnsubscribeProgress,
    indexNow: a.indexNow,
    operationReceipts: a.operationReceipts,
    rateLimitCharges: a.rateLimitCharges,
    r2AttachmentsManifest: a.r2AttachmentsManifest,
    r2ReferencesManifest: a.r2ReferencesManifest,
    chatObjectCount: a.chatObjectCount,
    realtimeObjectCount: a.realtimeObjectCount,
  }) === canonicalJson({
    d1Bookmark: b.d1Bookmark,
    tableCounts: b.tableCounts,
    chatDirectory: b.chatDirectory,
    outbox: b.outbox,
    emailUnsubscribeProgress: b.emailUnsubscribeProgress,
    indexNow: b.indexNow,
    operationReceipts: b.operationReceipts,
    rateLimitCharges: b.rateLimitCharges,
    r2AttachmentsManifest: b.r2AttachmentsManifest,
    r2ReferencesManifest: b.r2ReferencesManifest,
    chatObjectCount: b.chatObjectCount,
    realtimeObjectCount: b.realtimeObjectCount,
  });
}

function explainWatermarkDiff(before, after) {
  const diffs = [];
  if (before.d1Bookmark !== after.d1Bookmark) diffs.push({ kind: 'd1_bookmark', before: before.d1Bookmark, after: after.d1Bookmark });
  for (const name of new Set([...Object.keys(before.tableCounts), ...Object.keys(after.tableCounts)])) {
    if (before.tableCounts[name] !== after.tableCounts[name]) {
      diffs.push({ kind: 'table_count', table: name, before: before.tableCounts[name], after: after.tableCounts[name] });
    }
  }
  if (canonicalJson(before.chatDirectory) !== canonicalJson(after.chatDirectory)) {
    diffs.push({ kind: 'chat_directory', before: before.chatDirectory, after: after.chatDirectory });
  }
  if (before.r2AttachmentsManifest !== after.r2AttachmentsManifest) diffs.push({ kind: 'r2_attachments' });
  if (before.r2ReferencesManifest !== after.r2ReferencesManifest) diffs.push({ kind: 'r2_references' });
  if (before.chatObjectCount !== after.chatObjectCount) diffs.push({ kind: 'do_chat_count', before: before.chatObjectCount, after: after.chatObjectCount });
  return diffs;
}

export async function captureCloudflareBundle(adapter, { maxConvergenceRetries = 2 } = {}) {
  validateAdapterIdentity(adapter);
  const bracketedChanges = [];
  let attempt = 0;

  for (;;) {
    attempt++;
    const before = await captureWatermarks(adapter);
    const liveTables = await adapter.listTables();
    const extraTables = liveTables.filter(t => !ALLOWED_TABLE_SET.has(t));
    if (extraTables.length) throw new Error(`UNEXPECTED_TABLES:${extraTables.sort().join(',')}`);
    const missingTables = CLOUDFLARE_D1_TABLES.filter(t => !liveTables.includes(t));
    if (missingTables.length) throw new Error(`MISSING_SCHEMA_TABLES:${missingTables.sort().join(',')}`);

    const tables = {};
    const tableDigests = {};
    let rowCount = 0;
    const batchSize = 5;
    for (let i = 0; i < CLOUDFLARE_D1_TABLES.length; i += batchSize) {
      const slice = CLOUDFLARE_D1_TABLES.slice(i, i + batchSize);
      const fetched = await Promise.all(slice.map(async table => {
        const rows = sortRows(table, await adapter.readTable(table));
        return [table, rows, digestTable(table, rows)];
      }));
      for (const [table, rows, digest] of fetched) {
        tables[table] = rows;
        tableDigests[table] = digest;
        rowCount += rows.length;
      }
    }

    const [chatInventory, realtimeInventory, r2AttList, r2RefList, queues] = await Promise.all([
      adapter.listDoObjects('CHAT'),
      adapter.listDoObjects('REALTIME'),
      adapter.listR2Objects('ATTACHMENTS'),
      adapter.listR2Objects('CHAT_REFERENCES'),
      adapter.getQueueMetadata(),
    ]);

    const readBucket = async (bucketName, list) => {
      const items = [];
      for (const meta of [...list].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))) {
        const obj = await adapter.getR2Object(bucketName, meta.key);
        const bytes = Buffer.from(obj.bytes);
        items.push({
          key: meta.key,
          size: bytes.length,
          contentType: obj.contentType ?? 'application/octet-stream',
          sha256: sha256Hex(bytes),
          bodyBase64: bytes.toString('base64'),
        });
      }
      return items;
    };

    const [attachments, references] = await Promise.all([
      readBucket('ATTACHMENTS', r2AttList),
      readBucket('CHAT_REFERENCES', r2RefList),
    ]);

    const chatSessions = typeof adapter.inspectChatSessions === 'function'
      ? await adapter.inspectChatSessions(tables.chat_directory, chatInventory)
      : [];
    const realtimeRooms = typeof adapter.inspectRealtimeRooms === 'function'
      ? await adapter.inspectRealtimeRooms(realtimeInventory)
      : [];

    const after = await captureWatermarks(adapter);
    if (!watermarksEqual(before, after)) {
      bracketedChanges.push({ attempt, diffs: explainWatermarkDiff(before, after) });
      if (attempt <= maxConvergenceRetries) continue;
      throw new Error('UNCONVERGED_WATERMARK');
    }

    const outboxAudit = classifyOutbox(tables.outbox, tables.outbox_reviews);
    const classification = classifyDurableObjects(tables.chat_directory, chatInventory, chatSessions);
    const bundle = {
      version: 1,
      format: 'cloudflare-native-snapshot',
      capturedAt: after.capturedAt,
      stage: adapter.stage,
      worker: adapter.worker,
      d1Id: adapter.d1Id,
      watermarks: { before, after, converged: true, attempts: attempt, bracketedChanges },
      d1: { tables, tableDigests, rowCount },
      durableObjects: {
        chatInventory: [...chatInventory].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
        realtimeInventory: [...realtimeInventory].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
        chatSessions: [...chatSessions].sort((a, b) => ((a.header?.id ?? '') < (b.header?.id ?? '') ? -1 : 1)),
        realtimeRooms: [...realtimeRooms].sort((a, b) => ((a.objectId ?? '') < (b.objectId ?? '') ? -1 : 1)),
        classification,
        inspected: typeof adapter.inspectChatSessions === 'function',
      },
      r2: {
        attachments,
        references,
        attachmentsBytes: attachments.reduce((s, o) => s + o.size, 0),
        referencesBytes: references.reduce((s, o) => s + o.size, 0),
      },
      queues,
      outboxAudit,
    };
    bundle.digest = digestBundlePayload(bundle);
    verifyBundleIntegrity(bundle);
    return bundle;
  }
}

function assertDomainInvariants(bundle) {
  const knownOwners = new Set([
    ...bundle.d1.tables.identity_map.map(r => r.owner),
    ...bundle.d1.tables.legacy_identities.map(r => r.owner),
  ]);

  // 1. Owner consistency across D1 tables.
  for (const [table, field] of [
    ['bookmarks', 'owner'],
    ['reading_marks', 'owner'],
    ['reading_progress', 'owner'],
    ['text_annotations', 'owner'],
    ['private_notes', 'owner'],
    ['comments', 'owner'],
    ['comment_likes', 'owner'],
    ['article_likes', 'owner'],
    ['comment_images', 'owner'],
    ['consultation_threads', 'owner'],
    ['consultation_messages', 'sender_identity'],
    ['notifications', 'recipient'],
    ['assistant_conversations', 'owner'],
    ['assistant_runs', 'owner'],
    ['attachment_uploads', 'owner'],
    ['email_preferences', 'owner'],
  ]) {
    for (const row of bundle.d1.tables[table]) {
      const owner = row[field];
      if (!owner || !knownOwners.has(owner)) throw new Error(`OWNER_MISMATCH:${table}`);
    }
  }

  // 2. Attachment R2 object completeness.
  const attachmentKeys = new Set(bundle.r2.attachments.map(o => o.key));
  for (const src of bundle.d1.tables.attachment_sources) {
    if (src.object_key && !attachmentKeys.has(src.object_key)) {
      throw new Error('MISSING_R2_OBJECT');
    }
  }
  for (const img of bundle.d1.tables.comment_images) {
    if (img.object_key && !attachmentKeys.has(img.object_key)) {
      throw new Error('MISSING_R2_OBJECT');
    }
  }

  // 3. DO ChatSession owner & binding parity with D1.
  const convById = new Map(bundle.d1.tables.assistant_conversations.map(r => [r.id, r]));
  const dirById = new Map(bundle.d1.tables.chat_directory.map(r => [r.conversation_id, r]));
  for (const session of bundle.durableObjects.chatSessions) {
    const id = session.header?.id;
    const conv = convById.get(id);
    const dir = dirById.get(id);
    if (!conv || !dir) throw new Error('ORPHAN_DO_SESSION');
    if (session.header.owner !== conv.owner || session.header.threadId !== conv.thread_id) {
      throw new Error('OWNER_MISMATCH:chat_session');
    }
    if (dir.purged_at !== null && dir.purged_at !== undefined && (session.turns?.length ?? 0) > 0) {
      throw new Error('RESURRECTED_DELETION:chat_session');
    }
  }

  // 4. Duplicate notification detection.
  const notifKeys = new Set();
  for (const n of bundle.d1.tables.notifications) {
    const key = canonicalJson([n.recipient, n.kind, n.comment_id ?? null, n.thread_id ?? null, n.message_id ?? null]);
    if (notifKeys.has(key)) throw new Error('DUPLICATE_NOTIFICATION');
    notifKeys.add(key);
  }

  // 5. Duplicate outbox active event detection (same kind/resource/generation).
  const outboxKeys = new Set();
  for (const o of bundle.d1.tables.outbox) {
    const key = canonicalJson([o.kind, o.resource_id, o.revision ?? null, o.generation ?? 0]);
    if (outboxKeys.has(key)) throw new Error('DUPLICATE_DELIVERY');
    outboxKeys.add(key);
  }
}

export function reconcileCloudflareSnapshots(beforeBundle, afterBundle, { expectedDeltas = null } = {}) {
  verifyBundleIntegrity(beforeBundle);
  verifyBundleIntegrity(afterBundle);
  assertDomainInvariants(beforeBundle);
  assertDomainInvariants(afterBundle);

  // 1. Detect resurrected deletions on comments.
  const beforeComments = new Map(beforeBundle.d1.tables.comments.map(r => [r.id, r]));
  const afterComments = new Map(afterBundle.d1.tables.comments.map(r => [r.id, r]));
  for (const [id, prev] of beforeComments) {
    if (prev.deleted_at !== null && prev.deleted_at !== undefined) {
      const next = afterComments.get(id);
      if (!next || next.deleted_at === null || next.deleted_at === undefined || next.deleted_at !== prev.deleted_at) {
        throw new Error('RESURRECTED_DELETION:comments');
      }
    }
  }

  // 2. Detect resurrected deletions / purges on chat_directory.
  const beforeDir = new Map(beforeBundle.d1.tables.chat_directory.map(r => [r.conversation_id, r]));
  const afterDir = new Map(afterBundle.d1.tables.chat_directory.map(r => [r.conversation_id, r]));
  for (const [id, prev] of beforeDir) {
    const next = afterDir.get(id);
    if (prev.deleted_at !== null && prev.deleted_at !== undefined) {
      if (!next || next.deleted_at === null || next.deleted_at === undefined) {
        throw new Error('RESURRECTED_DELETION:chat_directory');
      }
    }
    if (prev.purged_at !== null && prev.purged_at !== undefined) {
      if (!next || next.purged_at === null || next.purged_at === undefined) {
        throw new Error('RESURRECTED_DELETION:chat_purged');
      }
    }
  }

  // 3. Detect illegal outbox replay of previously accepted/uncertain rows.
  const beforeOutbox = new Map(beforeBundle.d1.tables.outbox.map(r => [r.id, r]));
  const afterOutbox = new Map(afterBundle.d1.tables.outbox.map(r => [r.id, r]));
  for (const [id, prev] of beforeOutbox) {
    if (DO_NOT_REPLAY_OUTBOX_STATUSES.has(prev.status)) {
      const next = afterOutbox.get(id);
      if (!next) throw new Error('DROPPED_OUTBOX_HISTORY');
      if (prev.status === 'accepted' && next.status !== 'accepted') {
        throw new Error('DUPLICATE_DELIVERY:accepted_requeued');
      }
      if (prev.status === 'unknown' && (next.status === 'ready' || next.status === 'queued')) {
        throw new Error('DUPLICATE_DELIVERY:unknown_replayed');
      }
      if ((next.delivery_attempts ?? 0) > (prev.delivery_attempts ?? 0) && prev.status === 'accepted') {
        throw new Error('DUPLICATE_DELIVERY:attempt_incremented');
      }
    }
  }

  // 4. Per-table delta & rebuild check.
  const tables = {};
  let totalAdded = 0, totalChanged = 0, totalHardDeleted = 0, totalUnchanged = 0;
  for (const table of CLOUDFLARE_D1_TABLES) {
    const prevMap = new Map(beforeBundle.d1.tables[table].map(r => [rowKey(table, r), r]));
    const nextMap = new Map(afterBundle.d1.tables[table].map(r => [rowKey(table, r), r]));
    const added = [], changed = [], hardDeleted = [], unchanged = [];
    for (const [k, row] of nextMap) {
      if (!prevMap.has(k)) added.push(row);
      else if (canonicalJson(prevMap.get(k)) !== canonicalJson(row)) changed.push(row);
      else unchanged.push(row);
    }
    for (const [k] of prevMap) {
      if (!nextMap.has(k)) hardDeleted.push(k);
    }
    // Rebuild after state from before + delta and assert exact canonical digest equality.
    const removedSet = new Set(hardDeleted);
    const rebuilt = [];
    for (const [k, row] of prevMap) if (!removedSet.has(k)) rebuilt.push(row);
    const changedKeys = new Set(changed.map(r => rowKey(table, r)));
    const finalRows = sortRows(table, [
      ...rebuilt.filter(r => !changedKeys.has(rowKey(table, r))),
      ...changed,
      ...added,
    ]);
    if (digestTable(table, finalRows) !== afterBundle.d1.tableDigests[table]) {
      throw new Error(`DIFF_MISMATCH:${table}`);
    }
    tables[table] = {
      added: added.length,
      changed: changed.length,
      hardDeleted: hardDeleted.length,
      unchanged: unchanged.length,
    };
    totalAdded += added.length;
    totalChanged += changed.length;
    totalHardDeleted += hardDeleted.length;
    totalUnchanged += unchanged.length;
  }

  // 5. Verify optional expected delta list (zero dropped deltas).
  if (Array.isArray(expectedDeltas)) {
    for (const delta of expectedDeltas) {
      const { table, op, row } = delta;
      if (!ALLOWED_TABLE_SET.has(table)) throw new Error('DROPPED_DELTA:unknown_table');
      const nextMap = new Map(afterBundle.d1.tables[table].map(r => [rowKey(table, r), r]));
      const key = rowKey(table, row);
      if (op === 'delete') {
        if (nextMap.has(key)) throw new Error(`DROPPED_DELTA:${table}`);
      } else {
        const actual = nextMap.get(key);
        if (!actual || canonicalJson(actual) !== canonicalJson(row)) {
          throw new Error(`DROPPED_DELTA:${table}`);
        }
      }
    }
  }

  // 6. R2 diff.
  const r2Diff = {};
  for (const bucket of ['attachments', 'references']) {
    const prev = new Map(beforeBundle.r2[bucket].map(o => [o.key, o.sha256]));
    const next = new Map(afterBundle.r2[bucket].map(o => [o.key, o.sha256]));
    let added = 0, removed = 0, changed = 0;
    for (const [k, h] of next) {
      if (!prev.has(k)) added++;
      else if (prev.get(k) !== h) changed++;
    }
    for (const k of prev.keys()) if (!next.has(k)) removed++;
    r2Diff[bucket] = { added, removed, changed };
  }

  // 7. DO ChatSession diff.
  const prevChats = new Map(beforeBundle.durableObjects.chatSessions.map(s => [s.header.id, s]));
  const nextChats = new Map(afterBundle.durableObjects.chatSessions.map(s => [s.header.id, s]));
  let chatsAdded = 0, chatsVersionAdvanced = 0, turnsAdded = 0, chatsDeleted = 0, chatsPurged = 0;
  for (const [id, next] of nextChats) {
    const prev = prevChats.get(id);
    if (!prev) {
      chatsAdded++;
      turnsAdded += next.turns?.length ?? 0;
      continue;
    }
    if ((next.header.version ?? 0) > (prev.header.version ?? 0)) chatsVersionAdvanced++;
    if ((next.turns?.length ?? 0) > (prev.turns?.length ?? 0)) {
      turnsAdded += next.turns.length - prev.turns.length;
    }
    if (!prev.header.deleted && next.header.deleted) chatsDeleted++;
    if (prev.turns?.length > 0 && next.header.deleted && (next.turns?.length ?? 0) === 0) chatsPurged++;
  }

  return {
    ok: true,
    unexplainedDifferences: 0,
    totals: { added: totalAdded, changed: totalChanged, hardDeleted: totalHardDeleted, unchanged: totalUnchanged },
    tables,
    r2: r2Diff,
    durableObjects: { added: chatsAdded, versionAdvanced: chatsVersionAdvanced, turnsAdded, deleted: chatsDeleted, purged: chatsPurged },
  };
}

export function createCloudflareRestAdapter({
  accountId,
  token,
  stage = 'production',
  worker,
  d1Id,
  chatNamespaceId,
  realtimeNamespaceId,
  tasksQueueId,
  dlqQueueId,
  fetchImpl = fetch,
}) {
  if (!ACCOUNT_RE.test(accountId ?? '') || typeof token !== 'string' || !/^[\x21-\x7e]+$/.test(token)
    || !UUID_RE.test(d1Id ?? '') || !worker) {
    throw new Error('MISSING_CREDENTIAL');
  }
  const base = `https://api.cloudflare.com/client/v4/accounts/${accountId}`;
  const headers = { authorization: `Bearer ${token}` };

  const getJson = async apiPath => {
    const response = await fetchImpl(base + apiPath, {
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(45_000),
    });
    if (!response.ok || response.redirected) throw new Error(`CF_READ_FAILED:${response.status}`);
    const data = await response.json();
    if (data?.success !== true) throw new Error('CF_API_ERROR');
    return data;
  };

  const d1Select = async sql => {
    if (!/^SELECT /i.test(sql) || /;|\b(?:insert|update|delete|drop|alter|create|replace|pragma)\b/i.test(sql)) {
      throw new Error('UNSAFE_SQL_BLOCKED');
    }
    const response = await fetchImpl(`${base}/d1/database/${d1Id}/query`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ sql }),
      redirect: 'error',
      signal: AbortSignal.timeout(45_000),
    });
    if (!response.ok || response.redirected) throw new Error(`D1_READ_FAILED:${response.status}`);
    const data = await response.json();
    if (data?.success !== true || !Array.isArray(data.result?.[0]?.results)) {
      throw new Error('D1_QUERY_ERROR');
    }
    return data.result[0].results;
  };

  const bucketName = which => (which === 'ATTACHMENTS' ? `${worker}-attachments` : `${worker}-references`);

  return {
    stage,
    worker,
    d1Id,
    async getD1Bookmark() {
      const data = await getJson(`/d1/database/${d1Id}/time_travel/bookmark`);
      return data.result?.bookmark ?? null;
    },
    async listTables() {
      const rows = await d1Select("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name");
      return rows.map(r => r.name);
    },
    async countTable(table) {
      if (!ALLOWED_TABLE_SET.has(table)) throw new Error('DISALLOWED_TABLE');
      const rows = await d1Select(`SELECT count(*) AS n FROM "${table}"`);
      return Number(rows[0]?.n ?? 0);
    },
    async countTables(names) {
      const safe = names.filter(n => ALLOWED_TABLE_SET.has(n));
      if (!safe.length) return {};
      const exprs = safe.map(n => `(SELECT count(*) FROM "${n}") AS "${n}"`).join(', ');
      const rows = await d1Select(`SELECT ${exprs}`);
      const row = rows[0] ?? {};
      return Object.fromEntries(safe.map(n => [n, Number(row[n] ?? 0)]));
    },
    async readTable(table) {
      if (!ALLOWED_TABLE_SET.has(table)) throw new Error('DISALLOWED_TABLE');
      return d1Select(`SELECT * FROM "${table}"`);
    },
    async readWatermarkQueries() {
      const [chatDirectory, outbox, emailUnsubscribeProgress, indexNow, operationReceipts, rateLimitCharges] = await Promise.all([
        d1Select('SELECT count(*) AS total, coalesce(sum(CASE WHEN deleted_at IS NOT NULL THEN 1 ELSE 0 END),0) AS deleted, coalesce(sum(CASE WHEN purged_at IS NOT NULL THEN 1 ELSE 0 END),0) AS purged, coalesce(max(version),0) AS max_ver FROM chat_directory'),
        d1Select('SELECT count(*) AS total FROM outbox'),
        d1Select('SELECT batch, destination, watermark FROM email_unsubscribe_progress ORDER BY batch, destination'),
        d1Select('SELECT id, updated_at, expires, status, count FROM index_now ORDER BY id'),
        d1Select('SELECT count(*) AS total FROM operation_receipts'),
        d1Select('SELECT count(*) AS total, max(ts) AS max_ts FROM rate_limit_charges'),
      ]);
      return {
        chatDirectory: chatDirectory[0] ?? null,
        outbox: outbox[0] ?? null,
        emailUnsubscribeProgress,
        indexNow,
        operationReceipts: operationReceipts[0] ?? null,
        rateLimitCharges: rateLimitCharges[0] ?? null,
      };
    },
    async listDoObjects(kind) {
      const nsId = kind === 'CHAT' ? chatNamespaceId : realtimeNamespaceId;
      if (!nsId) return [];
      const items = [];
      let cursor = '';
      for (let i = 0; i < 50; i++) {
        const qs = cursor ? `?limit=1000&cursor=${encodeURIComponent(cursor)}` : '?limit=1000';
        const data = await getJson(`/workers/durable_objects/namespaces/${nsId}/objects${qs}`);
        for (const row of data.result ?? []) {
          items.push({ id: row.id, hasStoredData: row.hasStoredData ?? null });
        }
        cursor = data.result_info?.cursor ?? '';
        if (!cursor) break;
      }
      return items;
    },
    async listR2Objects(which) {
      const data = await getJson(`/r2/buckets/${bucketName(which)}/objects`);
      return (data.result ?? []).map(o => ({ key: o.key, size: o.size ?? 0, etag: o.etag ?? '' }));
    },
    async getR2Object(which, key) {
      const encoded = key.split('/').map(encodeURIComponent).join('/');
      const response = await fetchImpl(`${base}/r2/buckets/${bucketName(which)}/objects/${encoded}`, {
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(25_000),
      });
      if (!response.ok || response.redirected) throw new Error(`R2_READ_FAILED:${response.status}`);
      const bytes = new Uint8Array(await response.arrayBuffer());
      return { bytes, contentType: response.headers.get('content-type') ?? 'application/octet-stream' };
    },
    async getQueueMetadata() {
      const [tasks, dlq] = await Promise.all([
        tasksQueueId ? getJson(`/queues/${tasksQueueId}`) : Promise.resolve({ result: null }),
        dlqQueueId ? getJson(`/queues/${dlqQueueId}`) : Promise.resolve({ result: null }),
      ]);
      return {
        tasks: tasks.result && {
          queueName: tasks.result.queue_name,
          producers: tasks.result.producers_total_count ?? 0,
          consumers: tasks.result.consumers_total_count ?? 0,
          deliveryPaused: tasks.result.settings?.delivery_paused ?? false,
        },
        dlq: dlq.result && {
          queueName: dlq.result.queue_name,
          consumers: dlq.result.consumers_total_count ?? 0,
        },
      };
    },
  };
}

function loadLiveAuth() {
  const token = process.env.CLOUDFLARE_API_TOKEN?.trim();
  if (token) return token;
  const cfgPath = path.join(os.homedir(), 'Library/Preferences/cloudflare/config/default.json');
  const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
  if (!cfg.oauth_token) throw new Error('MISSING_CREDENTIAL');
  return cfg.oauth_token;
}

async function main() {
  const { values } = parseArgs({
    options: {
      'live-read-only': { type: 'boolean', default: false },
      'output-stdout': { type: 'boolean', default: false },
      'summary-file': { type: 'string' },
    },
  });
  if (!values['live-read-only']) {
    console.error('Usage: node scripts/snapshot/cloudflare-backup.mjs --live-read-only --output-stdout');
    process.exitCode = 2;
    return;
  }
  const token = loadLiveAuth();
  const adapter = createCloudflareRestAdapter({
    accountId: '204c96c4c30f2f25afd657495d67fe4d',
    token,
    stage: 'production',
    worker: 'tcitry-blog-backend-production',
    d1Id: '9d1912eb-c0be-40b3-bd7b-cc9aac35e8ae',
    chatNamespaceId: '3fbd2b227619475ea0c6c93c0922d3a0',
    realtimeNamespaceId: 'c565ba6badbf4540ac5c7c325dc5e9a2',
    tasksQueueId: '9a532360b1704cecbfd49f2eb48abda0',
    dlqQueueId: 'a30578471a424e0796d926ca32ae2250',
  });
  const bundle = await captureCloudflareBundle(adapter);
  if (values['summary-file']) {
    const out = path.resolve(values['summary-file']);
    await mkdir(path.dirname(out), { recursive: true, mode: 0o700 });
    await writeFile(out, JSON.stringify({
      capturedAt: bundle.capturedAt,
      digest: bundle.digest,
      rowCount: bundle.d1.rowCount,
      tableCount: CLOUDFLARE_D1_TABLES.length,
      converged: bundle.watermarks.converged,
      attempts: bundle.watermarks.attempts,
      durableObjects: bundle.durableObjects.classification,
      r2AttachmentsCount: bundle.r2.attachments.length,
      r2AttachmentsBytes: bundle.r2.attachmentsBytes,
      r2ReferencesCount: bundle.r2.references.length,
      r2ReferencesBytes: bundle.r2.referencesBytes,
      outboxAudit: bundle.outboxAudit,
      queues: bundle.queues,
    }, null, 2) + '\n', { mode: 0o600 });
  }
  if (values['output-stdout']) {
    process.stdout.write(canonicalJson(bundle));
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error?.message ?? 'BACKUP_FAILED');
    process.exitCode = 1;
  });
}
