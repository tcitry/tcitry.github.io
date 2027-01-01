// Deterministic, fail-closed reverse delta planner: Cloudflare (D1 + R2 + DO) -> Convex.
// Zero network side effects, zero mutation, never resurrects deletions, never replays emails.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { parseArgs } from 'node:util';

export const APP_TABLE_PAIRS = Object.freeze([
  ['articleLikes', 'article_likes'],
  ['assistantConversations', 'assistant_conversations'],
  ['assistantRuns', 'assistant_runs'],
  ['bookmarks', 'bookmarks'],
  ['commentImages', 'comment_images'],
  ['commentLikes', 'comment_likes'],
  ['commentStats', 'comment_stats'],
  ['comments', 'comments'],
  ['consultationMessages', 'consultation_messages'],
  ['consultationThreads', 'consultation_threads'],
  ['emailPreferences', 'email_preferences'],
  ['emailSendLog', 'email_send_log'],
  ['emailThreadThrottle', 'email_thread_throttle'],
  ['indexNow', 'index_now'],
  ['notifications', 'notifications'],
  ['privateNotes', 'private_notes'],
  ['readingMarks', 'reading_marks'],
  ['readingProgress', 'reading_progress'],
  ['textAnnotations', 'text_annotations'],
]);

export function sha256Hex(value) {
  return createHash('sha256').update(String(value ?? '')).digest('hex');
}

export function canonicalJson(value) {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (typeof value === 'object') {
    const keys = Object.keys(value).filter(k => value[k] !== undefined).sort();
    return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
  }
  return JSON.stringify(value);
}

const optStr = v => (v === null || v === undefined ? undefined : String(v));
const optNum = v => (v === null || v === undefined ? undefined : Number(v));
const optBool = v => (v === null || v === undefined ? undefined : Boolean(v));
const optJsonArr = v => {
  if (Array.isArray(v)) return v;
  if (typeof v === 'string' && v.trim()) {
    const parsed = JSON.parse(v);
    if (Array.isArray(parsed)) return parsed;
  }
  return undefined;
};

function stripUndefined(obj) {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));
}

function parseLegacyFields(row) {
  if (!row.legacy_fields) return {};
  try {
    const parsed = typeof row.legacy_fields === 'string' ? JSON.parse(row.legacy_fields) : row.legacy_fields;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function d1RowToConvexDoc(convexTable, row) {
  const legacy = parseLegacyFields(row);
  switch (convexTable) {
    case 'articleLikes':
      return stripUndefined({
        ...legacy,
        _id: row.id,
        pathname: row.pathname,
        owner: row.owner,
        title: optStr(row.title),
        createdAt: optNum(row.created_at),
        importSource: optStr(row.import_source),
      });
    case 'assistantConversations':
      return stripUndefined({
        ...legacy,
        _id: row.id,
        owner: row.owner,
        threadId: row.thread_id,
        title: row.title,
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at),
        activeRunId: optStr(row.active_run_id),
      });
    case 'assistantRuns':
      return stripUndefined({
        ...legacy,
        _id: row.id,
        conversationId: row.conversation_id,
        owner: row.owner,
        requestId: row.request_id,
        promptMessageId: row.prompt_message_id,
        promptOrder: Number(row.prompt_order),
        status: row.status,
        sources: optJsonArr(row.sources) ?? [],
        createdAt: Number(row.created_at),
        deadlineAt: Number(row.deadline_at),
        completedAt: optNum(row.completed_at),
        error: optStr(row.error),
        streamId: optStr(row.stream_id),
        phase: optStr(row.phase),
        toolCalls: optNum(row.tool_calls),
        quote: optStr(row.quote),
      });
    case 'bookmarks':
      return stripUndefined({
        ...legacy,
        _id: row.id,
        owner: row.owner,
        pathname: row.pathname,
        title: row.title,
        updatedAt: Number(row.updated_at),
      });
    case 'commentImages':
      return stripUndefined({
        ...legacy,
        _id: row.id,
        owner: row.owner,
        storageId: optStr(row.storage_id),
        contentType: row.content_type,
        size: Number(row.size),
        purpose: row.purpose,
        createdAt: Number(row.created_at),
        commentId: optStr(row.comment_id),
        threadId: optStr(row.thread_id),
        messageId: optStr(row.message_id),
        __objectKey: optStr(row.object_key),
      });
    case 'commentLikes':
      return stripUndefined({
        ...legacy,
        _id: row.id,
        commentId: row.comment_id,
        owner: row.owner,
        importSource: optStr(row.import_source),
      });
    case 'commentStats':
      return stripUndefined({
        ...legacy,
        _id: row.id,
        pathname: row.pathname,
        commentCount: Number(row.comment_count),
        likeCount: Number(row.like_count),
      });
    case 'comments':
      return stripUndefined({
        ...legacy,
        _id: row.id,
        pathname: row.pathname,
        authorName: row.author_name,
        body: row.body,
        createdAt: Number(row.created_at),
        articleTitle: optStr(row.article_title),
        parentId: optStr(row.parent_id),
        owner: row.owner,
        deletedAt: optNum(row.deleted_at),
        likeCount: optNum(row.like_count),
        imageIds: optJsonArr(row.image_ids),
        authorImageUrl: optStr(row.author_image_url),
        importSource: optStr(row.import_source),
        externalId: optStr(row.external_id),
        sourceDiscussionNumber: optNum(row.source_discussion_number),
        githubLogin: optStr(row.github_login),
        githubUserId: optNum(row.github_user_id),
        sourceUrl: optStr(row.source_url),
      });
    case 'consultationMessages':
      return stripUndefined({
        ...legacy,
        _id: row.id,
        threadId: row.thread_id,
        sender: row.sender,
        content: row.content,
        createdAt: Number(row.created_at),
        requestId: row.request_id,
        senderIdentity: row.sender_identity,
        imageIds: optJsonArr(row.image_ids),
      });
    case 'consultationThreads':
      return stripUndefined({
        ...legacy,
        _id: row.id,
        owner: row.owner,
        title: row.title,
        status: row.status,
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at),
        requestId: row.request_id,
      });
    case 'emailPreferences':
      return stripUndefined({
        ...legacy,
        _id: row.id,
        owner: row.owner,
        enabled: Boolean(row.enabled),
        commentReply: Boolean(row.comment_reply),
        likes: Boolean(row.likes),
        newComment: Boolean(row.new_comment),
        newsletter: Boolean(row.newsletter),
        unsubscribeToken: row.unsubscribe_token,
        cachedEmail: optStr(row.cached_email),
        emailDisabledAt: optNum(row.email_disabled_at),
        updatedAt: Number(row.updated_at),
      });
    case 'emailSendLog':
      return stripUndefined({
        ...legacy,
        _id: row.id,
        notificationId: optStr(row.notification_id),
        recipient: row.recipient,
        email: row.email,
        status: row.status,
        providerMessageId: optStr(row.provider_message_id),
        reason: optStr(row.reason),
        idempotencyKey: optStr(row.idempotency_key),
        createdAt: Number(row.created_at),
      });
    case 'emailThreadThrottle':
      return stripUndefined({
        ...legacy,
        _id: row.id,
        recipient: row.recipient,
        threadKey: row.thread_key,
        lastSentAt: Number(row.last_sent_at),
      });
    case 'indexNow':
      // Always clear stale lease/expires when moving back to Convex so IndexNow
      // cannot inherit a conflicting Cloudflare lock.
      return stripUndefined({
        ...legacy,
        _id: row.id,
        host: row.host,
        key: row.key,
        snapshot: row.snapshot,
        lease: '',
        expires: 0,
        status: row.status,
        count: Number(row.count),
        updatedAt: Number(row.updated_at),
      });
    case 'notifications':
      return stripUndefined({
        ...legacy,
        _id: row.id,
        recipient: row.recipient,
        kind: row.kind,
        createdAt: Number(row.created_at),
        readAt: optNum(row.read_at),
        commentId: optStr(row.comment_id),
        threadId: optStr(row.thread_id),
        messageId: optStr(row.message_id),
      });
    case 'privateNotes':
      return stripUndefined({
        ...legacy,
        _id: row.id,
        owner: row.owner,
        pathname: row.pathname,
        title: row.title,
        note: row.note,
        updatedAt: Number(row.updated_at),
      });
    case 'readingMarks':
      return stripUndefined({
        ...legacy,
        _id: row.id,
        owner: row.owner,
        pathname: row.pathname,
        title: row.title,
        status: row.status,
        updatedAt: Number(row.updated_at),
      });
    case 'readingProgress':
      return stripUndefined({
        ...legacy,
        _id: row.id,
        owner: row.owner,
        pathname: row.pathname,
        title: row.title,
        progress: Number(row.progress),
        updatedAt: Number(row.updated_at),
      });
    case 'textAnnotations':
      return stripUndefined({
        ...legacy,
        _id: row.id,
        owner: row.owner,
        pathname: row.pathname,
        title: row.title,
        type: row.type,
        quote: row.quote,
        prefix: row.prefix,
        suffix: row.suffix,
        note: optStr(row.note),
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at),
      });
    default:
      throw new Error(`UNSUPPORTED_TABLE:${convexTable}`);
  }
}

function normalizeForCompare(convexTable, doc) {
  const copy = { ...doc };
  delete copy._creationTime;
  delete copy.__objectKey;
  if (convexTable === 'indexNow') {
    copy.lease = '';
    copy.expires = 0;
  }
  if (convexTable === 'emailPreferences') {
    copy.enabled = optBool(copy.enabled);
    copy.commentReply = optBool(copy.commentReply);
    copy.likes = optBool(copy.likes);
    copy.newComment = optBool(copy.newComment);
    copy.newsletter = optBool(copy.newsletter);
  }
  return stripUndefined(copy);
}

function notifDedupKey(doc) {
  return canonicalJson([
    doc.recipient,
    doc.kind,
    doc.commentId ?? null,
    doc.threadId ?? null,
    doc.messageId ?? null,
  ]);
}

/**
 * Computes a fail-closed reverse migration plan from Cloudflare -> Convex.
 * - Never overwrites unchanged rows.
 * - Never resurrects soft-deleted comments or deleted/purged AI conversations.
 * - Never re-queues historical outbox or emailSendLog entries.
 * - Deduplicates notifications by semantic key.
 * - Clears IndexNow lease/expires when syncing checkpoint state.
 * - Captures pending unconsumed email_unsubscribe_inbox rows explicitly.
 */
export function buildReverseMigrationPlan({ cloudflareSnapshot, convexSnapshot }) {
  if (!cloudflareSnapshot?.d1?.tables) throw new Error('INVALID_CF_SNAPSHOT');
  if (!convexSnapshot?.tables) throw new Error('INVALID_CONVEX_SNAPSHOT');

  const d1Tables = cloudflareSnapshot.d1.tables;
  const cxTables = convexSnapshot.tables;
  const chatDirectory = new Map((d1Tables.chat_directory ?? []).map(r => [r.conversation_id, r]));
  const chatSessions = new Map((cloudflareSnapshot.durableObjects?.chatSessions ?? []).map(s => [s.header?.id, s]));

  // Deleted conversations must be propagated as deletions and NEVER inserted/resurrected.
  const deletedConversationIds = new Set();
  for (const [id, dir] of chatDirectory) {
    if (dir.deleted_at !== null && dir.deleted_at !== undefined) deletedConversationIds.add(id);
  }

  const plan = {
    version: 1,
    direction: 'cloudflare-to-convex',
    generatedAt: new Date().toISOString(),
    safety: {
      neverReplayEmails: true,
      neverResurrectDeletions: true,
      preserveUnchangedRows: true,
      clearIndexNowLease: true,
    },
    tables: {},
    chatDeletions: [],
    chatNewTurns: [],
    chatNewConversations: [],
    unsubscribeInboxPending: [],
    r2AttachmentsToUpload: [],
    blockedOutboxEntries: [],
    warnings: [],
    summary: {
      inserts: 0,
      updates: 0,
      deletes: 0,
      skippedUnchanged: 0,
      blockedSideEffects: 0,
    },
  };

  // 1. Refuse to replay any outbox entries (record for human audit only).
  for (const row of d1Tables.outbox ?? []) {
    plan.blockedOutboxEntries.push({
      id: row.id,
      kind: row.kind,
      status: row.status,
      reason: 'OUTBOX_NEVER_REPLAYED_ON_REVERSE_MIGRATION',
    });
    plan.summary.blockedSideEffects++;
  }

  // 2. Capture any unconsumed email_unsubscribe_inbox rows with watermark check.
  const unsubProgress = d1Tables.email_unsubscribe_progress ?? [];
  const maxWatermark = unsubProgress.reduce((m, r) => Math.max(m, Number(r.watermark ?? 0)), 0);
  for (const row of d1Tables.email_unsubscribe_inbox ?? []) {
    if (Number(row.seq ?? 0) > maxWatermark) {
      plan.unsubscribeInboxPending.push({
        seq: Number(row.seq),
        token: row.token,
        category: row.category ?? null,
        receivedAt: Number(row.received_at ?? Date.now()),
      });
    }
  }

  // 3. Collect existing notification dedup keys to avoid duplicates.
  const existingNotifKeys = new Set((cxTables.notifications ?? []).map(notifDedupKey));

  // 4. Per-table deterministic diff across all 19 app tables.
  for (const [cxTable, d1Table] of APP_TABLE_PAIRS) {
    const cfRows = d1Tables[d1Table] ?? [];
    const cxRows = cxTables[cxTable] ?? [];
    const cxById = new Map(cxRows.map(r => [r._id, r]));
    const cfById = new Map();
    const inserts = [];
    const updates = [];
    const deletes = [];
    let skippedUnchanged = 0;

    for (const raw of cfRows) {
      const converted = d1RowToConvexDoc(cxTable, raw);
      const id = converted._id;
      cfById.set(id, converted);

      if (cxTable === 'assistantConversations' && deletedConversationIds.has(id)) {
        if (cxById.has(id)) deletes.push({ _id: id, reason: 'CF_CHAT_DELETED' });
        continue;
      }
      if (cxTable === 'assistantRuns' && deletedConversationIds.has(converted.conversationId)) {
        if (cxById.has(id)) deletes.push({ _id: id, reason: 'CF_CHAT_DELETED' });
        continue;
      }

      const existing = cxById.get(id);
      if (!existing) {
        if (cxTable === 'notifications' && existingNotifKeys.has(notifDedupKey(converted))) {
          plan.warnings.push({ code: 'DUPLICATE_NOTIFICATION_SKIPPED', id });
          continue;
        }
        if (cxTable === 'commentImages' && converted.__objectKey) {
          plan.r2AttachmentsToUpload.push({
            commentImageId: id,
            objectKey: converted.__objectKey,
            contentType: converted.contentType,
            size: converted.size,
          });
        }
        const doc = { ...converted };
        delete doc.__objectKey;
        inserts.push(doc);
        if (cxTable === 'notifications') existingNotifKeys.add(notifDedupKey(converted));
        continue;
      }

      // Existing document: monotonic deletion check for comments.
      if (cxTable === 'comments' && existing.deletedAt !== undefined && converted.deletedAt === undefined) {
        throw new Error(`RESURRECTED_DELETION:comments:${id}`);
      }

      const normCx = normalizeForCompare(cxTable, existing);
      const normCf = normalizeForCompare(cxTable, converted);

      if (canonicalJson(normCx) === canonicalJson(normCf)) {
        skippedUnchanged++;
        continue;
      }

      // Monotonic safety: emailPreferences opt-out on CF must always be preserved,
      // and never allow an older row to overwrite a newer row silently.
      if (cxTable === 'emailPreferences' && existing.updatedAt > converted.updatedAt) {
        plan.warnings.push({ code: 'CONVEX_EMAIL_PREFS_NEWER_KEPT', id });
        skippedUnchanged++;
        continue;
      }

      const changedFields = {};
      for (const [k, val] of Object.entries(normCf)) {
        if (k === '_id') continue;
        if (canonicalJson(normCx[k]) !== canonicalJson(val)) {
          changedFields[k] = val;
        }
      }
      if (Object.keys(changedFields).length === 0) {
        skippedUnchanged++;
        continue;
      }
      updates.push({ _id: id, patch: changedFields, previousUpdatedAt: existing.updatedAt ?? null });
    }

    // Hard deletions propagated only when a record existed in Convex and is absent in Cloudflare D1
    // (never for emailSendLog/emailThreadThrottle which are append-only safety logs).
    if (cxTable !== 'emailSendLog' && cxTable !== 'emailThreadThrottle') {
      for (const cxRow of cxRows) {
        if (!cfById.has(cxRow._id)) {
          deletes.push({ _id: cxRow._id, reason: 'ABSENT_IN_CLOUDFLARE_D1' });
        }
      }
    }

    plan.tables[cxTable] = { inserts, updates, deletes, skippedUnchanged };
    plan.summary.inserts += inserts.length;
    plan.summary.updates += updates.length;
    plan.summary.deletes += deletes.length;
    plan.summary.skippedUnchanged += skippedUnchanged;
  }

  // 5. Inspect ChatSession DOs for deleted conversations, new conversations, or new turns.
  const cxConvById = new Map((cxTables.assistantConversations ?? []).map(c => [c._id, c]));
  const cxRunsByConv = new Map();
  for (const r of cxTables.assistantRuns ?? []) {
    if (!cxRunsByConv.has(r.conversationId)) cxRunsByConv.set(r.conversationId, []);
    cxRunsByConv.get(r.conversationId).push(r);
  }

  for (const convId of deletedConversationIds) {
    if (cxConvById.has(convId)) {
      plan.chatDeletions.push({ conversationId: convId, threadId: cxConvById.get(convId).threadId });
    }
  }

  for (const [convId, session] of chatSessions) {
    if (deletedConversationIds.has(convId) || session.header?.deleted) continue;
    const turns = [...(session.turns ?? [])].sort((a, b) => a.order - b.order);
    const existingConv = cxConvById.get(convId);
    if (!existingConv) {
      plan.chatNewConversations.push({
        conversationId: convId,
        owner: session.header.owner,
        threadId: session.header.threadId,
        title: session.header.title,
        updatedAt: session.header.updatedAt,
        turns,
      });
      continue;
    }
    const existingRunIds = new Set((cxRunsByConv.get(convId) ?? []).map(r => r._id));
    for (const turn of turns) {
      if (!existingRunIds.has(turn.id)) {
        plan.chatNewTurns.push({
          conversationId: convId,
          owner: session.header.owner,
          threadId: session.header.threadId,
          turn,
        });
      }
    }
  }

  // 6. R2 attachment existence verification.
  const attKeys = new Set((cloudflareSnapshot.r2?.attachments ?? []).map(o => o.key));
  for (const att of plan.r2AttachmentsToUpload) {
    if (!attKeys.has(att.objectKey)) {
      throw new Error(`MISSING_R2_ATTACHMENT:${att.objectKey}`);
    }
  }

  return plan;
}

/**
 * Computes expected commentStats from comments + commentLikes for sanity checks.
 */
export function computeExpectedCommentStats(comments, commentLikes) {
  const likesByComment = new Map();
  for (const l of commentLikes) {
    likesByComment.set(l.commentId, (likesByComment.get(l.commentId) ?? 0) + 1);
  }
  const byPath = new Map();
  for (const c of comments) {
    if (c.deletedAt !== undefined && c.deletedAt !== null) continue;
    const cur = byPath.get(c.pathname) ?? { commentCount: 0, likeCount: 0 };
    cur.commentCount++;
    cur.likeCount += likesByComment.get(c._id) ?? 0;
    byPath.set(c.pathname, cur);
  }
  return byPath;
}

function main() {
  const { values } = parseArgs({
    options: {
      'cf-snapshot': { type: 'string' },
      'convex-snapshot': { type: 'string' },
    },
  });
  if (!values['cf-snapshot'] || !values['convex-snapshot']) {
    console.error('Usage: node scripts/reverse-migration/reverse-diff.mjs --cf-snapshot <path> --convex-snapshot <path>');
    process.exitCode = 2;
    return;
  }
  const cloudflareSnapshot = JSON.parse(readFileSync(path.resolve(values['cf-snapshot']), 'utf8'));
  const convexSnapshot = JSON.parse(readFileSync(path.resolve(values['convex-snapshot']), 'utf8'));
  const plan = buildReverseMigrationPlan({ cloudflareSnapshot, convexSnapshot });
  console.log(JSON.stringify({
    direction: plan.direction,
    safety: plan.safety,
    summary: plan.summary,
    chatDeletions: plan.chatDeletions.length,
    chatNewConversations: plan.chatNewConversations.length,
    chatNewTurns: plan.chatNewTurns.length,
    unsubscribeInboxPending: plan.unsubscribeInboxPending.length,
    r2AttachmentsToUpload: plan.r2AttachmentsToUpload.length,
    blockedOutboxEntries: plan.blockedOutboxEntries.length,
    warnings: plan.warnings,
    tableBreakdown: Object.fromEntries(
      Object.entries(plan.tables)
        .filter(([, v]) => v.inserts.length || v.updates.length || v.deletes.length)
        .map(([k, v]) => [k, { inserts: v.inserts.length, updates: v.updates.length, deletes: v.deletes.length, skippedUnchanged: v.skippedUnchanged }]),
    ),
  }, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
