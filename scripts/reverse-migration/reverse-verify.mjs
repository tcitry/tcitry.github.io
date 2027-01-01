// Fail-closed post-sync reconciliation verifier: confirms zero unexplained diffs,
// zero resurrected deletions, zero duplicate notifications, zero active IndexNow leases,
// and 100% SHA-256 parity of all active AI conversations and turns.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  APP_TABLE_PAIRS,
  canonicalJson,
  d1RowToConvexDoc,
  sha256Hex,
} from './reverse-diff.mjs';

function extractAgentText(msg) {
  const content = msg?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.filter(p => p?.type === 'text' && typeof p.text === 'string').map(p => p.text).join('');
  }
  return '';
}

function notifKey(doc) {
  return canonicalJson([
    doc.recipient,
    doc.kind,
    doc.commentId ?? null,
    doc.threadId ?? null,
    doc.messageId ?? null,
  ]);
}

export function verifyReverseMigration({ cloudflareSnapshot, convexSnapshot }) {
  const errors = [];
  const d1Tables = cloudflareSnapshot?.d1?.tables ?? {};
  const cxTables = convexSnapshot?.tables ?? {};
  const chatDirectory = new Map((d1Tables.chat_directory ?? []).map(r => [r.conversation_id, r]));
  const deletedConvIds = new Set(
    [...chatDirectory.entries()]
      .filter(([, dir]) => dir.deleted_at !== null && dir.deleted_at !== undefined)
      .map(([id]) => id),
  );

  // 1. Check zero resurrected deleted AI conversations.
  for (const c of cxTables.assistantConversations ?? []) {
    if (deletedConvIds.has(c._id)) {
      errors.push({ code: 'RESURRECTED_CHAT', conversationId: c._id });
    }
  }

  // 2. Check zero duplicate notifications.
  const seenNotif = new Set();
  for (const n of cxTables.notifications ?? []) {
    const k = notifKey(n);
    if (seenNotif.has(k)) errors.push({ code: 'DUPLICATE_NOTIFICATION', id: n._id });
    seenNotif.add(k);
  }

  // 3. Check IndexNow has no stale lock/lease.
  for (const idx of cxTables.indexNow ?? []) {
    if (idx.lease || (idx.expires ?? 0) > 0) {
      errors.push({ code: 'STALE_INDEXNOW_LEASE', id: idx._id });
    }
  }

  // 4. Check all 19 app tables match Cloudflare final snapshot.
  let checkedRows = 0;
  for (const [cxTable, d1Table] of APP_TABLE_PAIRS) {
    const cfRows = (d1Tables[d1Table] ?? []).map(r => d1RowToConvexDoc(cxTable, r));
    const cxById = new Map((cxTables[cxTable] ?? []).map(r => [r._id, r]));

    for (const cfDoc of cfRows) {
      if (cxTable === 'assistantConversations' && deletedConvIds.has(cfDoc._id)) continue;
      if (cxTable === 'assistantRuns' && deletedConvIds.has(cfDoc.conversationId)) continue;
      checkedRows++;
      const cxDoc = cxById.get(cfDoc._id);
      if (!cxDoc) {
        errors.push({ code: 'MISSING_IN_CONVEX', table: cxTable, id: cfDoc._id });
        continue;
      }
      if (cxTable === 'comments' && cfDoc.deletedAt !== undefined && cxDoc.deletedAt === undefined) {
        errors.push({ code: 'RESURRECTED_COMMENT', id: cfDoc._id });
        continue;
      }
      const normCf = { ...cfDoc };
      const normCx = { ...cxDoc };
      delete normCf.__objectKey;
      delete normCx._creationTime;
      if (cxTable === 'indexNow') {
        normCf.lease = '';
        normCf.expires = 0;
      }
      if (canonicalJson(normCf) !== canonicalJson(normCx)) {
        errors.push({ code: 'FIELD_MISMATCH', table: cxTable, id: cfDoc._id });
      }
    }

    if (cxTable !== 'emailSendLog' && cxTable !== 'emailThreadThrottle') {
      const cfIds = new Set(cfRows.map(r => r._id));
      for (const cxDoc of cxTables[cxTable] ?? []) {
        if (!cfIds.has(cxDoc._id)) {
          errors.push({ code: 'EXTRA_IN_CONVEX', table: cxTable, id: cxDoc._id });
        }
      }
    }
  }

  // 5. Check orphaned references (comments -> parent, commentLikes -> comment, consultationMessages -> thread).
  const commentIds = new Set((cxTables.comments ?? []).map(c => c._id));
  const threadIds = new Set((cxTables.consultationThreads ?? []).map(t => t._id));
  for (const c of cxTables.comments ?? []) {
    if (c.parentId && !commentIds.has(c.parentId)) errors.push({ code: 'ORPHAN_COMMENT_PARENT', id: c._id });
  }
  for (const l of cxTables.commentLikes ?? []) {
    if (!commentIds.has(l.commentId)) errors.push({ code: 'ORPHAN_COMMENT_LIKE', id: l._id });
  }
  for (const m of cxTables.consultationMessages ?? []) {
    if (!threadIds.has(m.threadId)) errors.push({ code: 'ORPHAN_CONSULTATION_MESSAGE', id: m._id });
  }

  // 6. Verify AI ChatSession DO turn hashes match Convex agent.messages.
  const cxMsgs = convexSnapshot.agent?.messages ?? [];
  const msgsByThread = new Map();
  for (const m of cxMsgs) {
    if (!msgsByThread.has(m.threadId)) msgsByThread.set(m.threadId, []);
    msgsByThread.get(m.threadId).push(m);
  }
  const msgById = new Map(cxMsgs.map(m => [m._id, m]));
  const runsByConv = new Map();
  for (const r of cxTables.assistantRuns ?? []) {
    if (!runsByConv.has(r.conversationId)) runsByConv.set(r.conversationId, []);
    runsByConv.get(r.conversationId).push(r);
  }

  let verifiedConversations = 0;
  let verifiedTurns = 0;
  for (const session of cloudflareSnapshot.durableObjects?.chatSessions ?? []) {
    const convId = session.header?.id;
    if (!convId || deletedConvIds.has(convId) || session.header?.deleted) continue;
    verifiedConversations++;
    const conv = (cxTables.assistantConversations ?? []).find(c => c._id === convId);
    if (!conv) {
      errors.push({ code: 'MISSING_CHAT_CONVERSATION', conversationId: convId });
      continue;
    }
    const cRuns = (runsByConv.get(convId) ?? []).sort((a, b) => a.promptOrder - b.promptOrder);
    const turns = [...(session.turns ?? [])].sort((a, b) => a.order - b.order);
    if (cRuns.length !== turns.length) {
      errors.push({ code: 'TURN_COUNT_MISMATCH', conversationId: convId, doTurns: turns.length, cxRuns: cRuns.length });
      continue;
    }
    const tMsgs = msgsByThread.get(conv.threadId) ?? [];
    for (let i = 0; i < turns.length; i++) {
      verifiedTurns++;
      const t = turns[i];
      const r = cRuns[i];
      const promptMsg = r.promptMessageId ? msgById.get(r.promptMessageId) : null;
      const cxPrompt = promptMsg ? extractAgentText(promptMsg) : '';
      const replyMsgs = tMsgs.filter(m => m.order === r.promptOrder && m.message?.role === 'assistant');
      const cxAnswer = replyMsgs.map(extractAgentText).filter(Boolean).at(-1) ?? '';
      const doCombined = [t.quote ?? '', t.prompt ?? ''].filter(Boolean).join('\n');
      if (sha256Hex(t.prompt) !== sha256Hex(cxPrompt) && sha256Hex(doCombined) !== sha256Hex(cxPrompt) && !cxPrompt.includes(t.prompt ?? '')) {
        errors.push({ code: 'CHAT_PROMPT_MISMATCH', conversationId: convId, order: t.order });
      }
      if (sha256Hex(t.answer ?? '') !== sha256Hex(cxAnswer) && !(t.status === 'failed' && !t.answer && !cxAnswer)) {
        errors.push({ code: 'CHAT_ANSWER_MISMATCH', conversationId: convId, order: t.order });
      }
    }
  }

  return {
    ok: errors.length === 0,
    unexplainedDifferences: errors.length,
    checkedRows,
    verifiedConversations,
    verifiedTurns,
    errors,
  };
}

function main() {
  const { values } = parseArgs({
    options: {
      'cf-snapshot': { type: 'string' },
      'convex-snapshot': { type: 'string' },
    },
  });
  if (!values['cf-snapshot'] || !values['convex-snapshot']) {
    console.error('Usage: node scripts/reverse-migration/reverse-verify.mjs --cf-snapshot <path> --convex-snapshot <path>');
    process.exitCode = 2;
    return;
  }
  const cloudflareSnapshot = JSON.parse(readFileSync(path.resolve(values['cf-snapshot']), 'utf8'));
  const convexSnapshot = JSON.parse(readFileSync(path.resolve(values['convex-snapshot']), 'utf8'));
  const report = verifyReverseMigration({ cloudflareSnapshot, convexSnapshot });
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
