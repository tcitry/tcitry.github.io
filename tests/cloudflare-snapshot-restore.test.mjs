import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { restoreApplication } from '../scripts/snapshot/restore.mjs';

const migrations = new URL('../migrations/', import.meta.url);
const names = readdirSync(migrations).filter(name => /^000[1-6]_.*\.sql$/.test(name)).sort();
const verify = { verifyOnly: true };

function fixture(t, stage = 'dev', history = false) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  sql.exec('PRAGMA foreign_keys=ON');
  if (history) sql.exec('CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)');
  for (const name of names) {
    sql.exec(readFileSync(new URL(name, migrations), 'utf8'));
    if (history) sql.prepare('INSERT INTO d1_migrations (name) VALUES (?)').run(name);
  }
  if (stage) sql.prepare('INSERT INTO backend_environment VALUES (1,?)').run(stage);
  const state = { batches: 0 };
  const db = {
    prepare(query) {
      const stmt = sql.prepare(query);
      function bind(...values) {
        return {
          run: () => ({ meta: stmt.run(...values) }),
          all: () => ({ results: stmt.all(...values) }),
          first: () => stmt.get(...values) ?? null,
        };
      }
      return { ...bind(), bind };
    },
    async batch(statements) {
      state.batches++;
      state.beforeBatch?.();
      sql.exec('BEGIN');
      try {
        const result = statements.map(s => s.run());
        sql.exec('COMMIT');
        return result;
      } catch (error) {
        sql.exec('ROLLBACK');
        throw error;
      }
    },
  };
  const count = table => sql.prepare('SELECT count(*) AS n FROM ' + table).get().n;
  return { db, sql, state, count };
}

const snapshot = (...entries) => ({ batch: 's0', version: 1, sourceHash: 'd'.repeat(64), entries });
const entry = (table, id, fields) => ({
  key: JSON.stringify(['root', table, id]),
  body: JSON.stringify({ _id: id, _creationTime: 1700000000123.875, ...fields }),
});
const page = { owner: 'reader', pathname: '/fixture/', title: "Title ' and ?", updatedAt: 123 };
const bookmark = entry('bookmarks', 'same', page);
const comment = { owner: 'reader', pathname: '/fixture/', authorName: 'Author', body: 'Reply', createdAt: 1 };
const removed = { ...comment, body: '', authorName: '', imageIds: [], likeCount: 0, deletedAt: 10 };
const conversation = { owner: 'reader', threadId: 'thread', title: '', createdAt: 1, updatedAt: 2, activeRunId: 'run' };
const run = { conversationId: 'chat', owner: 'reader', requestId: 'request', promptMessageId: 'prompt',
  promptOrder: 0, sources: [], status: 'running', createdAt: 1, deadlineAt: 2 };
const image = entry('commentImages', 'pic', { owner: 'reader', storageId: 'file', purpose: 'comment',
  commentId: 'child', contentType: 'image/png', size: 50, createdAt: 5 });
const attachment = {
  object_key: 'snapshot/s0/' + createHash('sha256').update('["root","file"]').digest('hex'),
  sha256: 'a'.repeat(64),
};
const attachments = new Map([['file', attachment]]);

test('all 19 tables round-trip together, restoring replies before sealing and runs before active pointers', async t => {
  const { db, sql, state, count } = fixture(t, 'dev', true);
  const data = snapshot(
    { key: '["root","_schema","comments"]', body: 'ZmFrZQ==' },
    { key: '["root","_tables","comments"]', body: '10000' },
    { key: '["root","_storage","file"]', body: '{}' },
    { key: '["agent","threads","thread"]', body: '{}' },
    { key: '["rateLimiter","rateLimits","same"]', body: '{}' },
    entry('assistantRuns', 'run', run), entry('assistantConversations', 'chat', conversation),
    image,
    entry('comments', 'child', { ...comment, parentId: 'parent', imageIds: ['pic'], likeCount: 1 }),
    entry('comments', 'parent', { ...removed, parentId: 'grandparent' }),
    entry('comments', 'grandparent', removed),
    entry('commentLikes', 'like', { commentId: 'child', owner: 'reader' }),
    entry('commentStats', 'stats', { pathname: page.pathname, commentCount: 1, likeCount: 1 }),
    entry('articleLikes', 'heart', { pathname: page.pathname, owner: 'reader' }),
    entry('consultationMessages', 'message', { threadId: 'question', sender: 'member', senderIdentity: 'reader',
      content: 'synthetic', createdAt: 1, requestId: 'm' }),
    entry('consultationThreads', 'question', { owner: 'reader', title: 'Test', status: 'waiting', createdAt: 1,
      updatedAt: 2, requestId: 't' }),
    entry('emailPreferences', 'prefs', { owner: 'reader', enabled: true, commentReply: true, likes: false,
      newComment: false, newsletter: false, unsubscribeToken: 'synthetic', updatedAt: 1, resendContactId: 'legacy' }),
    entry('notifications', 'notice', { recipient: 'reader', kind: 'new_comment', createdAt: 1, commentId: 'missing' }),
    entry('emailSendLog', 'log', { recipient: 'reader', email: 'synthetic@example.invalid', status: 'queued', createdAt: 2 }),
    entry('emailThreadThrottle', 'throttle', { recipient: 'reader', threadKey: 'key', lastSentAt: 1 }),
    entry('indexNow', 'checkpoint', { host: 'example.invalid', key: 'fixture',
      snapshot: JSON.stringify([['/test/', 'a'.repeat(64)]]), lease: '', expires: 0, status: 'done', count: 1, updatedAt: 1 }),
    bookmark, entry('readingMarks', 'same', { ...page, status: 'read' }),
    entry('readingProgress', 'same', { ...page, progress: 0.375 }),
    entry('privateNotes', 'same', { ...page, note: '长'.repeat(50000) }),
    entry('textAnnotations', 'same', { ...page, type: 'underline', quote: 'test', prefix: '', suffix: '', createdAt: 1 }),
  );
  const summary = { rows: 21, tables: 19 };
  assert.deepEqual(await restoreApplication(db, data, {attachments}), summary);
  assert.equal(count('outbox') + count('operation_receipts') + count('rate_limit_charges'), 0);
  assert.equal(sql.prepare('SELECT count(*) AS n FROM comments WHERE deleted_at=10').get().n, 2);
  assert.equal(sql.prepare('SELECT active_run_id FROM assistant_conversations').get().active_run_id, 'run');
  assert.equal(sql.prepare('SELECT creation_time FROM bookmarks').get().creation_time, 1700000000123.875);
  sql.exec('PRAGMA query_only=ON');
  assert.deepEqual(await restoreApplication(db, data, { ...verify, attachments }), summary);
  await assert.rejects(restoreApplication(db, data, {attachments}), /SNAPSHOT_RESTORE_NOT_ISOLATED/);
  assert.equal(state.batches, 1);
});

test('reject an unexpected environment, schema, migration, outbox or existing business state before writing', async t => {
  for (const stage of ['production', 'preview', '']) {
    const { db, state } = fixture(t, stage);
    await assert.rejects(restoreApplication(db, snapshot(bookmark)), /SNAPSHOT_RESTORE_NOT_ISOLATED/);
    assert.equal(state.batches, 0);
  }
  for (const change of [
    'CREATE TABLE unknown (id TEXT)', 'DROP TRIGGER comments_reply_guard',
    "UPDATE d1_migrations SET name='wrong' WHERE id=1", 'PRAGMA foreign_keys=OFF',
    "UPDATE rate_limit_policies SET capacity=100 WHERE name='likes'",
    "INSERT INTO legacy_identities VALUES ('fixture','unresolved')",
    "INSERT INTO private_notes VALUES('fixture',1,'member','/test/','title',1,'note')",
    "INSERT INTO outbox (id,event_key,kind,resource_id,revision,not_before,created_at,updated_at,next_at) VALUES ('id','key','fixture','r','1',0,0,0,0)",
  ]) {
    const { db, sql, state } = fixture(t, 'dev', true);
    sql.exec(change);
    await assert.rejects(restoreApplication(db, snapshot(bookmark)), /SNAPSHOT_RESTORE_/);
    assert.equal(state.batches, 0);
  }
});

test('inside-batch isolation and late foreign key or uniqueness failures leave no partial writes', async t => {
  const { db, sql, state, count } = fixture(t);
  await assert.rejects(restoreApplication(db, snapshot(bookmark,
    entry('commentLikes', 'like', { owner: 'reader', commentId: 'orphan' }))), /SNAPSHOT_RESTORE_FAILED/);
  assert.equal(count('bookmarks'), 0);
  await assert.rejects(restoreApplication(db, snapshot(bookmark, entry('bookmarks', 'another', page))),
    error => error.message === 'SNAPSHOT_RESTORE_FAILED' && !error.cause);
  assert.equal(count('bookmarks'), 0);
  state.beforeBatch = () => sql.exec("INSERT INTO legacy_identities VALUES('raced','unresolved')");
  await assert.rejects(restoreApplication(db, snapshot(bookmark)), /SNAPSHOT_RESTORE_FAILED/);
  assert.equal(count('legacy_identities'), 1);
  assert.equal(count('bookmarks'), 0);
});

test('verify-only compares all IDs, all fields, all tables and outbox without changing rows', async t => {
  const { db, sql, state } = fixture(t);
  await assert.rejects(restoreApplication(db, snapshot(bookmark), verify), /SNAPSHOT_RESTORE_MISMATCH/);
  assert.equal(state.batches, 0);
  await restoreApplication(db, snapshot(bookmark));
  for (const damage of [
    "UPDATE bookmarks SET id='changed'", "UPDATE bookmarks SET title='edited'", 'DELETE FROM bookmarks',
    "INSERT INTO private_notes VALUES('extra',1,'reader','/test/','title',1,'note')",
    "INSERT INTO outbox (id,event_key,kind,resource_id,revision,not_before,created_at,updated_at,next_at) VALUES ('id','key','fixture','r','1',0,0,0,0)",
  ]) {
    sql.exec('BEGIN');
    sql.exec(damage);
    await assert.rejects(restoreApplication(db, snapshot(bookmark), verify), /SNAPSHOT_RESTORE_(MISMATCH|NOT_ISOLATED)/);
    sql.exec('ROLLBACK');
  }
  assert.equal(state.batches, 1);
});

test('reject unsafe JSON, wrong or duplicate IDs, graph errors, absent object metadata and oversized batches', async t => {
  const { db, state } = fixture(t);
  const corrupt = value => ({ ...bookmark, body: bookmark.body.replace('"updatedAt":123', '"updatedAt":' + value) });
  for (const data of [
    snapshot(corrupt('9007199254740993')), snapshot(corrupt('123.00000000000000001')),
    snapshot(corrupt('123,"updatedAt":124')), snapshot(corrupt('-0.0')),
    snapshot({ ...bookmark, key: '["root","bookmarks","other"]' }), snapshot(bookmark, bookmark),
    snapshot(entry('comments', 'a', { ...comment, parentId: 'b' }), entry('comments', 'b', { ...comment, parentId: 'a' })),
    snapshot(entry('comments', 'a', { ...removed, body: 'private-removed-text' })),
    snapshot(entry('comments', 'a', { ...comment, likeCount: 1 })),
    snapshot(entry('comments', 'a', { ...comment, imageIds: ['missing'] })),
    snapshot(entry('commentStats', 'stats', { pathname: page.pathname, commentCount: 1, likeCount: 0 })),
    snapshot(entry('assistantConversations', 'chat', conversation), entry('assistantRuns', 'run', { ...run, status: 'completed' })),
    snapshot(image), snapshot(entry('privateNotes', 'same', { ...page, note: 'a'.repeat(1_000_001) })),
    snapshot(...Array.from({ length: 97 }, (_, i) => entry('bookmarks', String(i), { ...page, pathname: '/' + i }))),
  ]) await assert.rejects(restoreApplication(db, data), /SNAPSHOT_RESTORE_/);
  await assert.rejects(restoreApplication(db, snapshot(image, entry('comments', 'child', comment)),
    { attachments }), /SNAPSHOT_RESTORE_IMAGE_BINDING/);
  await assert.rejects(restoreApplication(db, snapshot(image), {
    attachments: new Map([['file', { ...attachment, object_key: attachment.object_key.replace('/s0/', '/s1/') }]]),
  }), /SNAPSHOT_RESTORE_ATTACHMENT/);
  await assert.rejects(restoreApplication(db, snapshot(bookmark), {verifyOnly: 'false'}), /SNAPSHOT_RESTORE_INPUT/);
  assert.equal(state.batches, 0);
});
