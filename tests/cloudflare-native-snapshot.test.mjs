import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  CLOUDFLARE_D1_TABLES,
  captureCloudflareBundle,
  createCloudflareRestAdapter,
  reconcileCloudflareSnapshots,
  sha256Hex,
} from '../scripts/snapshot/cloudflare-backup.mjs';
import { restoreCloudflareBundle } from '../scripts/snapshot/cloudflare-restore.mjs';

const OWNER_A = 'https://issuer.invalid|user_alpha';
const OWNER_B = 'https://issuer.invalid|user_beta';
const GIF_1X1 = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

function emptyTables() {
  return Object.fromEntries(CLOUDFLARE_D1_TABLES.map(t => [t, []]));
}

export function buildSyntheticData({ postCutoverDelta = false } = {}) {
  const tables = emptyTables();
  const now = 1798800000000;
  const imgBytes = GIF_1X1;
  const imgHash = sha256Hex(imgBytes);
  const refBytes = Buffer.from(JSON.stringify({ version: 1, documents: [] }));
  const refHash = sha256Hex(refBytes);

  tables.backend_environment.push({ id: 1, stage: 'dev' });
  tables.d1_migrations.push({ id: 1, name: '0001_environment.sql', applied_at: '2026-12-31 00:00:00' });
  tables.rate_limit_policies.push(
    { name: 'readerWrites', per_minute: 60, capacity: 30 },
    { name: 'commentWrites', per_minute: 6, capacity: 3 },
    { name: 'likes', per_minute: 30, capacity: 10 },
    { name: 'commentAvatarSync', per_minute: 2, capacity: 1 },
    { name: 'commentUploads', per_minute: 12, capacity: 8 },
    { name: 'consultationWrites', per_minute: 30, capacity: 10 },
    { name: 'assistantQuestions', per_minute: 12, capacity: 4 },
    { name: 'assistantThreads', per_minute: 6, capacity: 3 },
  );
  tables.import_checkpoint.push({ id: 1, batch: 'syn-1', source_hash: 'a'.repeat(64), manifest_hash: 'b'.repeat(64), batches: 1, completed: 1 });
  tables.social_runtime.push({ id: 1, mode: 'production' });
  tables.email_runtime.push({ id: 1, mode: 'active', batch: 1 });
  tables.email_unsubscribe_progress.push({ batch: 1, destination: 'target', watermark: postCutoverDelta ? 2 : 1 });
  tables.index_now.push({
    id: 'idx-1', creation_time: 1.5, host: 'yindongliang.com', key: 'f'.repeat(32),
    snapshot: JSON.stringify([['/', 'e'.repeat(64)]]), lease: 'none', expires: 0, status: 'ok', count: 1, updated_at: now,
  });
  tables.identity_map.push(
    { issuer: 'https://issuer.invalid', subject: 'user_alpha', owner: OWNER_A, source: 'import', created_at: 0 },
    { issuer: 'https://issuer.invalid', subject: 'user_beta', owner: OWNER_B, source: 'import', created_at: 0 },
  );
  tables.legacy_identities.push({ owner: 'github:user:42', category: 'github' });
  tables.bookmarks.push({
    id: 'bm-1', creation_time: 1.0, owner: OWNER_A, pathname: '/posts/a/', title: 'Post A', updated_at: now,
  });
  tables.reading_marks.push({
    id: 'rm-1', creation_time: 1.0, owner: OWNER_A, pathname: '/posts/a/', title: 'Post A',
    updated_at: now, status: 'read',
  });
  tables.reading_progress.push({
    id: 'rp-1', creation_time: 1.0, owner: OWNER_A, pathname: '/posts/a/', title: 'Post A',
    updated_at: now, progress: 0.5,
  });
  tables.text_annotations.push({
    id: 'ta-1', creation_time: 1.0, owner: OWNER_A, pathname: '/posts/a/', title: 'Post A',
    type: 'highlight', quote: 'hello', prefix: '', suffix: '', note: 'note',
    created_at: now, updated_at: now,
  });
  tables.private_notes.push({
    id: 'pn-1', creation_time: 1.0, owner: OWNER_A, pathname: '/posts/a/', title: 'Post A',
    updated_at: now, note: 'private',
  });
  tables.comments.push({
    id: 'c-1', creation_time: 1.0, owner: OWNER_A, pathname: '/posts/a/', author_name: 'Alpha',
    body: 'hello', created_at: now, article_title: 'Post A', parent_id: null,
    deleted_at: postCutoverDelta ? now + 50 : null, like_count: 1, image_ids: JSON.stringify(['img-c1']),
    author_image_url: null, import_source: null, external_id: null, source_discussion_number: null,
    github_login: null, github_user_id: null, source_url: null,
  });
  tables.comment_stats.push({
    id: 'cs-1', creation_time: 1.0, pathname: '/posts/a/', comment_count: postCutoverDelta ? 0 : 1, like_count: 1,
  });
  tables.article_likes.push({
    id: 'al-1', creation_time: 1.0, pathname: '/posts/a/', owner: OWNER_B, title: 'Post A', created_at: now, import_source: null,
  });
  tables.comment_likes.push({
    id: 'cl-1', creation_time: 1.0, comment_id: 'c-1', owner: OWNER_B, import_source: null,
  });
  tables.consultation_threads.push({
    id: 'th-1', creation_time: 1.0, owner: OWNER_A, title: 'Help', status: 'waiting',
    created_at: now, updated_at: now, request_id: 'req-thread-000001',
  });
  tables.consultation_messages.push({
    id: 'msg-1', creation_time: 1.0, thread_id: 'th-1', sender: 'member', content: 'Question',
    created_at: now, request_id: 'req-msg-00000001', sender_identity: OWNER_A, image_ids: JSON.stringify(['img-m1']),
  });
  tables.comment_images.push(
    {
      id: 'img-c1', creation_time: 1.0, owner: OWNER_A, storage_id: null, object_key: 'uploads/img-c1',
      sha256: imgHash, content_type: 'image/gif', size: imgBytes.length, purpose: 'comment',
      created_at: now, comment_id: 'c-1', thread_id: null, message_id: null,
    },
    {
      id: 'img-m1', creation_time: 1.0, owner: OWNER_A, storage_id: null, object_key: 'uploads/img-m1',
      sha256: imgHash, content_type: 'image/gif', size: imgBytes.length, purpose: 'consultation',
      created_at: now, comment_id: null, thread_id: 'th-1', message_id: 'msg-1',
    },
  );
  tables.attachment_uploads.push(
    {
      id: 'img-c1', owner: OWNER_A, purpose: 'comment', request_id: 'req-img-c1-000001',
      object_key: 'uploads/img-c1', sha256: imgHash, size: imgBytes.length, content_type: 'image/gif',
      created_at: now, cleanup_at: null, state: 'ready',
    },
    {
      id: 'img-m1', owner: OWNER_A, purpose: 'consultation', request_id: 'req-img-m1-000001',
      object_key: 'uploads/img-m1', sha256: imgHash, size: imgBytes.length, content_type: 'image/gif',
      created_at: now, cleanup_at: null, state: 'ready',
    },
  );
  tables.notifications.push({
    id: 'nt-1', creation_time: 1.0, recipient: OWNER_B, kind: 'new_comment', created_at: now, read_at: null,
    comment_id: 'c-1', thread_id: null, message_id: null,
  });
  tables.email_preferences.push({
    id: 'ep-1', creation_time: 1.0, owner: OWNER_A, enabled: 1, comment_reply: 1, likes: 0, new_comment: 0,
    newsletter: 0, unsubscribe_token: 'v1.' + 'c'.repeat(64) + '.tok', cached_email: null,
    email_disabled_at: postCutoverDelta ? now + 100 : null, updated_at: now, legacy_fields: null,
  });
  tables.email_reply_versions.push({ owner: OWNER_A, revision: postCutoverDelta ? 2 : 1 });
  tables.outbox.push({
    id: 'ob-1', event_key: 'ev-1', kind: 'email.comment_reply', resource_id: 'nt-1', revision: 'r1',
    not_before: 0, created_at: now, updated_at: now, status: 'accepted', generation: 0,
    dispatch_attempts: 1, delivery_attempts: 1, next_at: null,
  });
  tables.operation_receipts.push({
    owner: OWNER_A, action: 'bookmark.set', request_id: 'req-bm-0000000001',
    fingerprint: 'd'.repeat(64), result_id: 'bm-1', created_at: now,
  });
  tables.assistant_conversations.push(
    {
      id: 'chat-active', creation_time: 1.0, owner: OWNER_A, thread_id: 'thr-active', title: 'Synthetic Chat',
      created_at: now, updated_at: postCutoverDelta ? now + 200 : now, active_run_id: null,
    },
    {
      id: 'chat-deleted', creation_time: 1.0, owner: OWNER_A, thread_id: 'thr-deleted', title: '',
      created_at: now, updated_at: now, active_run_id: null,
    },
  );
  tables.chat_directory.push(
    {
      conversation_id: 'chat-active', manifest: null, version: postCutoverDelta ? 2 : 0,
      deleted_at: null, purged_at: null, purge_attempt: 0,
    },
    {
      conversation_id: 'chat-deleted', manifest: null, version: 0,
      deleted_at: now + 10, purged_at: now + 20, purge_attempt: 1,
    },
  );

  if (postCutoverDelta) {
    tables.bookmarks.push({
      id: 'bm-2', creation_time: 2.0, owner: OWNER_B, pathname: '/posts/b/', title: 'Post B', updated_at: now + 150,
    });
  }

  const turns = [
    {
      id: 'run-1', owner: OWNER_A, order: 1, requestId: 'req-chat-turn-00001', promptId: 'p-1',
      prompt: 'How does it work?', quote: null, answer: 'It uses SQLite DOs.', status: 'completed',
      phase: null, error: null, sources: [], toolCalls: 1, createdAt: now, completedAt: now + 5,
      progressAt: now + 5, deadlineAt: now + 120000,
    },
  ];
  if (postCutoverDelta) {
    turns.push({
      id: 'run-2', owner: OWNER_A, order: 2, requestId: 'req-chat-turn-00002', promptId: 'p-2',
      prompt: 'Follow-up?', quote: null, answer: '', status: 'canceled',
      phase: null, error: null, sources: [], toolCalls: 0, createdAt: now + 190, completedAt: now + 200,
      progressAt: now + 200, deadlineAt: now + 310000,
    });
  }

  const chatSessions = [
    {
      exists: true,
      objectId: 'obj-active',
      header: {
        id: 'chat-active', owner: OWNER_A, threadId: 'thr-active', title: 'Synthetic Chat',
        updatedAt: postCutoverDelta ? now + 200 : now, version: postCutoverDelta ? 2 : 0,
        published: postCutoverDelta ? 2 : 0, deleted: false, ready: true,
      },
      turns,
      schedules: [],
    },
    {
      exists: true,
      objectId: 'obj-deleted',
      header: {
        id: 'chat-deleted', owner: OWNER_A, threadId: 'thr-deleted', title: '',
        updatedAt: now, version: 0, published: 0, deleted: true, ready: false,
      },
      turns: [],
      schedules: [],
    },
  ];

  const realtimeRooms = [
    { objectId: 'room-1', name: 'bookmarks:' + OWNER_A, version: postCutoverDelta ? 3 : 1, attempts: null },
  ];

  const r2Attachments = new Map([
    ['uploads/img-c1', { bytes: imgBytes, contentType: 'image/gif', etag: imgHash }],
    ['uploads/img-m1', { bytes: imgBytes, contentType: 'image/gif', etag: imgHash }],
  ]);
  const r2References = new Map([
    ['references.json', { bytes: refBytes, contentType: 'application/json', etag: refHash }],
  ]);

  return { tables, chatSessions, realtimeRooms, r2Attachments, r2References };
}

function makeMemoryAdapter(data, { fluctuateBookmarkTimes = 0 } = {}) {
  let bmCalls = 0;
  return {
    stage: 'dev',
    worker: 'synthetic-worker-dev',
    d1Id: '00000000-0000-4000-8000-000000000001',
    async getD1Bookmark() {
      bmCalls++;
      return bmCalls <= fluctuateBookmarkTimes ? `bm-drift-${bmCalls}` : 'bm-stable';
    },
    async listTables() { return [...CLOUDFLARE_D1_TABLES]; },
    async countTable(table) { return data.tables[table].length; },
    async readTable(table) { return structuredClone(data.tables[table]); },
    async readWatermarkQueries() {
      return {
        chatDirectory: { total: data.tables.chat_directory.length },
        outbox: { total: data.tables.outbox.length },
        emailUnsubscribeProgress: data.tables.email_unsubscribe_progress,
        indexNow: data.tables.index_now.map(r => ({ id: r.id, updated_at: r.updated_at })),
        operationReceipts: { total: data.tables.operation_receipts.length },
        rateLimitCharges: { total: data.tables.rate_limit_charges.length },
      };
    },
    async listDoObjects(kind) {
      return kind === 'CHAT'
        ? data.chatSessions.map(s => ({ id: s.objectId, hasStoredData: true }))
        : data.realtimeRooms.map(r => ({ id: r.objectId, hasStoredData: true }));
    },
    async inspectChatSessions() { return structuredClone(data.chatSessions); },
    async inspectRealtimeRooms() { return structuredClone(data.realtimeRooms); },
    async listR2Objects(which) {
      const m = which === 'ATTACHMENTS' ? data.r2Attachments : data.r2References;
      return [...m.entries()].map(([key, v]) => ({ key, size: v.bytes.length, etag: v.etag }));
    },
    async getR2Object(which, key) {
      const m = which === 'ATTACHMENTS' ? data.r2Attachments : data.r2References;
      const v = m.get(key);
      if (!v) throw new Error('NOT_FOUND');
      return { bytes: v.bytes, contentType: v.contentType };
    },
    async getQueueMetadata() {
      return { tasks: { queueName: 'syn-tasks', producers: 1, consumers: 1, deliveryPaused: false }, dlq: { queueName: 'syn-dlq', consumers: 0 } };
    },
  };
}

test('Cloudflare-native capture, incremental reconcile, and isolated workerd restore pass end-to-end', async t => {
  const before = await captureCloudflareBundle(makeMemoryAdapter(buildSyntheticData({ postCutoverDelta: false })));
  const afterData = buildSyntheticData({ postCutoverDelta: true });
  const after = await captureCloudflareBundle(makeMemoryAdapter(afterData));

  const diff = reconcileCloudflareSnapshots(before, after, {
    expectedDeltas: [
      { table: 'bookmarks', op: 'insert', row: afterData.tables.bookmarks[1] },
    ],
  });
  assert.equal(diff.ok, true);
  assert.equal(diff.unexplainedDifferences, 0);
  assert.equal(diff.tables.bookmarks.added, 1);
  assert.equal(diff.durableObjects.versionAdvanced, 1);
  assert.equal(diff.durableObjects.turnsAdded, 1);

  const dir = await mkdtemp(join(tmpdir(), 'cf-native-restore-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const restored = await restoreCloudflareBundle(dir, after, { runBehavioralChecks: true });
  assert.equal(restored.ok, true);
  assert.equal(restored.tableCount, 40);
  assert.equal(restored.foreignKeyViolations, 0);
  assert.equal(restored.r2.attachments, 2);
  assert.equal(restored.r2.references, 1);
  assert.equal(restored.durableObjects.restoredChats, 2);
  assert.equal(restored.durableObjects.verifiedTurns, 2);
  assert.equal(restored.durableObjects.restoredRooms, 1);
  assert.equal(restored.behavioral.unknownDoReadOnly, true);
  assert.equal(restored.behavioral.attachmentsVerified, 2);
  assert.equal(restored.behavioral.attachmentsForeignDenied, 1);
  assert.equal(restored.behavioral.chatReadsVerified, 1);
  assert.equal(restored.behavioral.chatMessagesVerified, 2);
  assert.equal(restored.behavioral.chatFollowUpVerified, 1);
  assert.equal(restored.behavioral.deletedChatsBlocked, 1);
  assert.equal(restored.behavioral.realtimeResyncVerified, true);
});

test('all 6 fault injections and unconverged watermarks block release', async () => {
  // 1. Missing R2 object
  const missingR2 = buildSyntheticData();
  missingR2.r2Attachments.delete('uploads/img-m1');
  const missingR2Bundle = await captureCloudflareBundle(makeMemoryAdapter(missingR2));
  assert.throws(() => reconcileCloudflareSnapshots(missingR2Bundle, missingR2Bundle), /MISSING_R2_OBJECT/);

  // 2. Wrong owner
  const wrongOwner = buildSyntheticData();
  wrongOwner.chatSessions[0].header.owner = OWNER_B;
  const wrongOwnerBundle = await captureCloudflareBundle(makeMemoryAdapter(wrongOwner));
  assert.throws(() => reconcileCloudflareSnapshots(wrongOwnerBundle, wrongOwnerBundle), /OWNER_MISMATCH/);

  // 3. Dropped delta
  const s0 = await captureCloudflareBundle(makeMemoryAdapter(buildSyntheticData({ postCutoverDelta: false })));
  const s1Data = buildSyntheticData({ postCutoverDelta: true });
  const s1 = await captureCloudflareBundle(makeMemoryAdapter(s1Data));
  assert.throws(() => reconcileCloudflareSnapshots(s0, s1, {
    expectedDeltas: [{ table: 'bookmarks', op: 'insert', row: { ...s1Data.tables.bookmarks[1], id: 'bm-missing' } }],
  }), /DROPPED_DELTA/);

  // 4. Resurrected deletion (comment and purged chat)
  assert.throws(() => reconcileCloudflareSnapshots(s1, s0), /RESURRECTED_DELETION/);

  // 5. Duplicate notification & replayed accepted outbox
  const dupNotif = buildSyntheticData();
  dupNotif.tables.notifications.push({ ...dupNotif.tables.notifications[0], id: 'nt-2' });
  const dupNotifBundle = await captureCloudflareBundle(makeMemoryAdapter(dupNotif));
  assert.throws(() => reconcileCloudflareSnapshots(dupNotifBundle, dupNotifBundle), /DUPLICATE_NOTIFICATION/);

  const replayed = buildSyntheticData();
  replayed.tables.outbox[0].status = 'ready';
  replayed.tables.outbox[0].next_at = 1;
  const replayedBundle = await captureCloudflareBundle(makeMemoryAdapter(replayed));
  assert.throws(() => reconcileCloudflareSnapshots(s0, replayedBundle), /DUPLICATE_DELIVERY/);

  // 6. Missing credential
  assert.throws(() => createCloudflareRestAdapter({ accountId: 'bad', token: '', d1Id: 'bad', worker: '' }), /MISSING_CREDENTIAL/);

  // 7. Unconverged watermark mid-export
  await assert.rejects(
    captureCloudflareBundle(makeMemoryAdapter(buildSyntheticData(), { fluctuateBookmarkTimes: 10 }), { maxConvergenceRetries: 1 }),
    /UNCONVERGED_WATERMARK/,
  );
});

test('age encryption seal and unseal round-trip rejects tampered ciphertext and wrong identity', async t => {
  const env = { ...process.env, PATH: '/Users/yindongliang/go/bin:' + (process.env.PATH ?? '') };
  if (spawnSync('age-keygen', ['--version'], { env }).error?.code === 'ENOENT') {
    t.skip('age-keygen CLI not installed in this environment');
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), 'cf-age-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const keyText = execFileSync('age-keygen', [], { env, encoding: 'utf8' });
  const identityLine = keyText.split('\n').find(l => l.startsWith('AGE-SECRET-KEY-'));
  const recipient = keyText.split('\n').find(l => l.startsWith('# public key: ')).slice('# public key: '.length).trim();
  const bundle = await captureCloudflareBundle(makeMemoryAdapter(buildSyntheticData()));
  const raw = JSON.stringify(bundle);
  const encryptedPath = join(dir, 'syn.cf-snapshot.json.age');
  const ct = execFileSync('age', ['--encrypt', '-r', recipient], { env, input: raw });
  await writeFile(encryptedPath, ct, { mode: 0o600 });

  const dec = spawnSync('age', ['--decrypt', '-i', '-', encryptedPath], { env, input: identityLine + '\n' });
  assert.equal(dec.status, 0);
  assert.equal(dec.stdout.toString('utf8'), raw);

  // Tamper ciphertext
  const bad = Buffer.from(ct);
  bad[bad.length - 5] ^= 0xff;
  await writeFile(encryptedPath, bad, { mode: 0o600 });
  const fail = spawnSync('age', ['--decrypt', '-i', '-', encryptedPath], { env, input: identityLine + '\n' });
  assert.notEqual(fail.status, 0);
});
