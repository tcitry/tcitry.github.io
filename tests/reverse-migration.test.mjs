import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildReverseMigrationPlan,
  computeExpectedCommentStats,
  d1RowToConvexDoc,
} from '../scripts/reverse-migration/reverse-diff.mjs';
import { verifyReverseMigration } from '../scripts/reverse-migration/reverse-verify.mjs';

function emptyD1Tables() {
  return {
    article_likes: [],
    assistant_conversations: [],
    assistant_runs: [],
    bookmarks: [],
    chat_directory: [],
    comment_images: [],
    comment_likes: [],
    comment_stats: [],
    comments: [],
    consultation_messages: [],
    consultation_threads: [],
    email_preferences: [],
    email_send_log: [],
    email_thread_throttle: [],
    email_unsubscribe_inbox: [],
    email_unsubscribe_progress: [],
    index_now: [],
    notifications: [],
    outbox: [],
    private_notes: [],
    reading_marks: [],
    reading_progress: [],
    text_annotations: [],
  };
}

function emptyConvexTables() {
  return {
    articleLikes: [],
    assistantConversations: [],
    assistantRuns: [],
    bookmarks: [],
    commentImages: [],
    commentLikes: [],
    commentStats: [],
    comments: [],
    consultationMessages: [],
    consultationThreads: [],
    emailPreferences: [],
    emailSendLog: [],
    emailThreadThrottle: [],
    indexNow: [],
    notifications: [],
    privateNotes: [],
    readingMarks: [],
    readingProgress: [],
    textAnnotations: [],
  };
}

test('reverse-diff handles unchanged baseline with zero writes and clears IndexNow lease', () => {
  const cf = {
    d1: {
      tables: {
        ...emptyD1Tables(),
        comments: [{ id: 'c1', pathname: '/a/', author_name: 'Alice', body: 'hi', created_at: 100, owner: 'o1' }],
        index_now: [{ id: 'i1', host: 'yindongliang.com', key: 'k1', snapshot: '[["/a/","' + 'a'.repeat(64) + '"]]', lease: 'old-lease', expires: 999999, status: 'HTTP 429', count: 1, updated_at: 200 }],
      },
    },
    r2: { attachments: [] },
    durableObjects: { chatSessions: [] },
  };
  const cx = {
    tables: {
      ...emptyConvexTables(),
      comments: [{ _id: 'c1', _creationTime: 1, pathname: '/a/', authorName: 'Alice', body: 'hi', createdAt: 100, owner: 'o1' }],
      indexNow: [{ _id: 'i1', _creationTime: 1, host: 'yindongliang.com', key: 'k1', snapshot: '[["/a/","' + 'a'.repeat(64) + '"]]', lease: '', expires: 0, status: 'unchanged', count: 0, updatedAt: 150 }],
    },
    agent: { messages: [] },
  };

  const plan = buildReverseMigrationPlan({ cloudflareSnapshot: cf, convexSnapshot: cx });
  assert.equal(plan.summary.inserts, 0);
  assert.equal(plan.summary.deletes, 0);
  assert.equal(plan.summary.updates, 1);
  assert.equal(plan.summary.skippedUnchanged, 1);
  assert.deepEqual(plan.tables.indexNow.updates[0].patch, { status: 'HTTP 429', count: 1, updatedAt: 200 });
  assert.equal(plan.tables.indexNow.updates[0].patch.lease, undefined);

  // Apply plan in-memory and verify
  cx.tables.indexNow[0] = { ...cx.tables.indexNow[0], ...plan.tables.indexNow.updates[0].patch };
  const verified = verifyReverseMigration({ cloudflareSnapshot: cf, convexSnapshot: cx });
  assert.equal(verified.ok, true);
  assert.equal(verified.unexplainedDifferences, 0);

  // Re-running planner is idempotent (0 writes)
  const rerun = buildReverseMigrationPlan({ cloudflareSnapshot: cf, convexSnapshot: cx });
  assert.equal(rerun.summary.inserts + rerun.summary.updates + rerun.summary.deletes, 0);
});

test('reverse-diff handles full synthetic post-cutover deltas without replaying emails or resurrecting deletions', () => {
  const cf = {
    d1: {
      tables: {
        ...emptyD1Tables(),
        comments: [
          { id: 'c1', pathname: '/p/', author_name: 'Alice', body: 'kept', created_at: 10, owner: 'o1', author_image_url: 'https://img.example/a.png' },
          { id: 'c2', pathname: '/p/', author_name: 'Bob', body: 'deleted', created_at: 20, owner: 'o2', deleted_at: 500 },
          { id: 'c3', pathname: '/p/', author_name: 'Carol', body: 'new', created_at: 300, owner: 'o3', image_ids: '["img1"]' },
        ],
        comment_images: [
          { id: 'img1', owner: 'o3', storage_id: 's1', object_key: 'comments/img1.png', content_type: 'image/png', size: 123, purpose: 'comment', created_at: 300, comment_id: 'c3' },
        ],
        comment_likes: [{ id: 'cl1', comment_id: 'c3', owner: 'o1' }],
        article_likes: [{ id: 'al1', pathname: '/p/', owner: 'o1', title: 'P', created_at: 310 }],
        bookmarks: [{ id: 'bm1', pathname: '/p/', owner: 'o1', title: 'P', updated_at: 320 }],
        reading_marks: [{ id: 'rm1', pathname: '/p/', owner: 'o1', title: 'P', status: 'read', updated_at: 330 }],
        reading_progress: [{ id: 'rp1', pathname: '/p/', owner: 'o1', title: 'P', progress: 0.75, updated_at: 340 }],
        consultation_threads: [{ id: 'ct1', owner: 'o1', title: 'Help', status: 'waiting', created_at: 350, updated_at: 350, request_id: 'req1' }],
        consultation_messages: [{ id: 'cm1', thread_id: 'ct1', sender: 'member', content: 'hi', created_at: 350, request_id: 'req1', sender_identity: 'o1', image_ids: '[]' }],
        email_preferences: [{ id: 'ep1', owner: 'o1', enabled: 0, comment_reply: 0, likes: 0, new_comment: 0, newsletter: 0, unsubscribe_token: 'tok1', updated_at: 400 }],
        email_unsubscribe_inbox: [{ seq: 2, token: 'tok2', category: 'commentReply', received_at: 410 }],
        email_unsubscribe_progress: [{ batch: 1, destination: 'target', watermark: 1 }],
        notifications: [
          { id: 'n1', recipient: 'o1', kind: 'comment_reply', created_at: 300, comment_id: 'c3' },
          { id: 'n_dup', recipient: 'o1', kind: 'comment_reply', created_at: 301, comment_id: 'c3' },
        ],
        outbox: [{ id: 'ob1', kind: 'email.comment_reply', status: 'accepted' }],
        assistant_conversations: [
          { id: 'conv_del', owner: 'o1', thread_id: 'th_del', title: 'Old', created_at: 1, updated_at: 2 },
          { id: 'conv_old', owner: 'o1', thread_id: 'th_old', title: 'Followup', created_at: 1, updated_at: 600 },
          { id: 'conv_new', owner: 'o1', thread_id: 'th_new', title: 'Brand new', created_at: 700, updated_at: 700 },
        ],
        assistant_runs: [
          { id: 'r_del', conversation_id: 'conv_del', owner: 'o1', request_id: 'rq0', prompt_message_id: 'pm0', prompt_order: 1, status: 'completed', sources: '[]', created_at: 1, deadline_at: 2, completed_at: 2 },
          { id: 'r_old_1', conversation_id: 'conv_old', owner: 'o1', request_id: 'rq1', prompt_message_id: 'pm1', prompt_order: 1, status: 'completed', sources: '[]', created_at: 1, deadline_at: 2, completed_at: 2 },
          { id: 'r_old_2', conversation_id: 'conv_old', owner: 'o1', request_id: 'rq2', prompt_message_id: 'pm2', prompt_order: 2, status: 'completed', sources: '[]', created_at: 590, deadline_at: 650, completed_at: 600 },
        ],
        chat_directory: [
          { conversation_id: 'conv_del', version: 1, deleted_at: 550, purged_at: 555 },
          { conversation_id: 'conv_old', version: 1, deleted_at: null, purged_at: null },
          { conversation_id: 'conv_new', version: 1, deleted_at: null, purged_at: null },
        ],
      },
    },
    r2: { attachments: [{ key: 'comments/img1.png', size: 123 }] },
    durableObjects: {
      chatSessions: [
        { header: { id: 'conv_old', owner: 'o1', threadId: 'th_old', title: 'Followup', updatedAt: 600, deleted: false }, turns: [{ id: 'r_old_1', order: 1, prompt: 'q1', answer: 'a1', status: 'completed' }, { id: 'r_old_2', order: 2, prompt: 'q2', answer: 'a2', status: 'completed' }] },
        { header: { id: 'conv_new', owner: 'o1', threadId: 'th_new', title: 'Brand new', updatedAt: 700, deleted: false }, turns: [{ id: 'r_new_1', order: 1, prompt: 'nq1', answer: 'na1', status: 'completed' }] },
      ],
    },
  };

  const cx = {
    tables: {
      ...emptyConvexTables(),
      comments: [
        { _id: 'c1', pathname: '/p/', authorName: 'Alice', body: 'kept', createdAt: 10, owner: 'o1' },
        { _id: 'c2', pathname: '/p/', authorName: 'Bob', body: 'deleted', createdAt: 20, owner: 'o2' },
      ],
      emailPreferences: [{ _id: 'ep1', owner: 'o1', enabled: true, commentReply: true, likes: false, newComment: false, newsletter: false, unsubscribeToken: 'tok1', updatedAt: 100 }],
      assistantConversations: [
        { _id: 'conv_del', owner: 'o1', threadId: 'th_del', title: 'Old', createdAt: 1, updatedAt: 2 },
        { _id: 'conv_old', owner: 'o1', threadId: 'th_old', title: 'Followup', createdAt: 1, updatedAt: 2 },
      ],
      assistantRuns: [
        { _id: 'r_del', conversationId: 'conv_del', owner: 'o1', requestId: 'rq0', promptMessageId: 'pm0', promptOrder: 1, status: 'completed', sources: [], createdAt: 1, deadlineAt: 2, completedAt: 2 },
        { _id: 'r_old_1', conversationId: 'conv_old', owner: 'o1', requestId: 'rq1', promptMessageId: 'pm1', promptOrder: 1, status: 'completed', sources: [], createdAt: 1, deadlineAt: 2, completedAt: 2 },
      ],
    },
    agent: { messages: [] },
  };

  const plan = buildReverseMigrationPlan({ cloudflareSnapshot: cf, convexSnapshot: cx });

  // Comment avatar sync update + soft-delete propagation + new comment insert
  assert.equal(plan.tables.comments.updates.length, 2);
  assert.equal(plan.tables.comments.updates.find(u => u._id === 'c1').patch.authorImageUrl, 'https://img.example/a.png');
  assert.equal(plan.tables.comments.updates.find(u => u._id === 'c2').patch.deletedAt, 500);
  assert.equal(plan.tables.comments.inserts.length, 1);

  // R2 attachment flagged for upload
  assert.equal(plan.r2AttachmentsToUpload.length, 1);
  assert.equal(plan.r2AttachmentsToUpload[0].objectKey, 'comments/img1.png');

  // Outbox blocked, duplicate notification skipped, pending unsubscribe captured
  assert.equal(plan.blockedOutboxEntries.length, 1);
  assert.equal(plan.tables.notifications.inserts.length, 1);
  assert.ok(plan.warnings.some(w => w.code === 'DUPLICATE_NOTIFICATION_SKIPPED'));
  assert.equal(plan.unsubscribeInboxPending.length, 1);
  assert.equal(plan.unsubscribeInboxPending[0].token, 'tok2');

  // Email preference unsubscribe synced
  assert.equal(plan.tables.emailPreferences.updates[0].patch.enabled, false);

  // Chat deletion propagated, new turn & new conversation detected
  assert.equal(plan.chatDeletions.length, 1);
  assert.equal(plan.chatDeletions[0].conversationId, 'conv_del');
  assert.equal(plan.tables.assistantConversations.deletes[0]._id, 'conv_del');
  assert.equal(plan.chatNewConversations.length, 1);
  assert.equal(plan.chatNewConversations[0].conversationId, 'conv_new');
  assert.equal(plan.chatNewTurns.length, 1);
  assert.equal(plan.chatNewTurns[0].turn.id, 'r_old_2');

  // Recomputed commentStats matches active comments only
  const allComments = [
    d1RowToConvexDoc('comments', cf.d1.tables.comments[0]),
    d1RowToConvexDoc('comments', cf.d1.tables.comments[1]),
    d1RowToConvexDoc('comments', cf.d1.tables.comments[2]),
  ];
  const stats = computeExpectedCommentStats(allComments, [d1RowToConvexDoc('commentLikes', cf.d1.tables.comment_likes[0])]);
  assert.deepEqual(stats.get('/p/'), { commentCount: 2, likeCount: 1 });
});

test('reverse-diff fails closed on resurrected comment deletion and missing R2 attachment', () => {
  const cfResurrect = {
    d1: { tables: { ...emptyD1Tables(), comments: [{ id: 'c1', pathname: '/a/', author_name: 'A', body: 'x', created_at: 1, owner: 'o1' }] } },
    r2: { attachments: [] },
    durableObjects: { chatSessions: [] },
  };
  const cxDeleted = {
    tables: { ...emptyConvexTables(), comments: [{ _id: 'c1', pathname: '/a/', authorName: 'A', body: 'x', createdAt: 1, owner: 'o1', deletedAt: 99 }] },
    agent: { messages: [] },
  };
  assert.throws(() => buildReverseMigrationPlan({ cloudflareSnapshot: cfResurrect, convexSnapshot: cxDeleted }), /RESURRECTED_DELETION:comments:c1/);

  const cfMissingR2 = {
    d1: { tables: { ...emptyD1Tables(), comment_images: [{ id: 'i1', owner: 'o1', storage_id: 's1', object_key: 'missing.png', content_type: 'image/png', size: 10, purpose: 'comment', created_at: 1 }] } },
    r2: { attachments: [] },
    durableObjects: { chatSessions: [] },
  };
  assert.throws(() => buildReverseMigrationPlan({ cloudflareSnapshot: cfMissingR2, convexSnapshot: { tables: emptyConvexTables(), agent: { messages: [] } } }), /MISSING_R2_ATTACHMENT/);
});

test('reverse-verify rejects stale IndexNow lease, duplicate notification, resurrected chat, and mismatched AI answer', () => {
  const cf = {
    d1: {
      tables: {
        ...emptyD1Tables(),
        chat_directory: [{ conversation_id: 'conv_del', deleted_at: 100 }],
        assistant_conversations: [{ id: 'conv_live', owner: 'o1', thread_id: 'th1', title: 'T', created_at: 1, updated_at: 2 }],
        assistant_runs: [{ id: 'r1', conversation_id: 'conv_live', owner: 'o1', request_id: 'rq1', prompt_message_id: 'pm1', prompt_order: 1, status: 'completed', sources: '[]', created_at: 1, deadline_at: 2, completed_at: 2 }],
      },
    },
    durableObjects: {
      chatSessions: [{ header: { id: 'conv_live', owner: 'o1', threadId: 'th1', title: 'T', updatedAt: 2, deleted: false }, turns: [{ id: 'r1', order: 1, prompt: 'hello', answer: 'expected-answer', status: 'completed' }] }],
    },
  };
  const cxBad = {
    tables: {
      ...emptyConvexTables(),
      indexNow: [{ _id: 'i1', host: 'yindongliang.com', key: 'k', snapshot: '[]', lease: 'stuck', expires: 999, status: 'ok', count: 0, updatedAt: 1 }],
      notifications: [
        { _id: 'n1', recipient: 'o1', kind: 'comment_reply', createdAt: 1, commentId: 'c1' },
        { _id: 'n2', recipient: 'o1', kind: 'comment_reply', createdAt: 2, commentId: 'c1' },
      ],
      assistantConversations: [
        { _id: 'conv_del', owner: 'o1', threadId: 'th_del', title: 'D', createdAt: 1, updatedAt: 2 },
        { _id: 'conv_live', owner: 'o1', threadId: 'th1', title: 'T', createdAt: 1, updatedAt: 2 },
      ],
      assistantRuns: [
        { _id: 'r1', conversationId: 'conv_live', owner: 'o1', requestId: 'rq1', promptMessageId: 'pm1', promptOrder: 1, status: 'completed', sources: [], createdAt: 1, deadlineAt: 2, completedAt: 2 },
      ],
    },
    agent: {
      messages: [
        { _id: 'pm1', threadId: 'th1', order: 1, message: { role: 'user', content: 'hello' } },
        { _id: 'am1', threadId: 'th1', order: 1, message: { role: 'assistant', content: 'wrong-answer' } },
      ],
    },
  };

  const report = verifyReverseMigration({ cloudflareSnapshot: cf, convexSnapshot: cxBad });
  assert.equal(report.ok, false);
  const codes = new Set(report.errors.map(e => e.code));
  assert.ok(codes.has('STALE_INDEXNOW_LEASE'));
  assert.ok(codes.has('DUPLICATE_NOTIFICATION'));
  assert.ok(codes.has('RESURRECTED_CHAT'));
  assert.ok(codes.has('CHAT_ANSWER_MISMATCH'));
});
