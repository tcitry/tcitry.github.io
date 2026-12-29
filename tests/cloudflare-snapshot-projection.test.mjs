import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { applicationTables, fromApplicationRow, toApplicationRow } from '../scripts/snapshot/projection.mjs';

const ms = 1_700_000_000_000;
const page = { owner: 'alice', pathname: '/docs/old-path/', title: '旧文 🌿', updatedAt: ms };
const hash = value => createHash('sha256').update(value).digest('hex');
const attachment = {
  object_key: 'snapshot/s0/' + hash(JSON.stringify(['root', 'storage'])),
  sha256: hash('demo'),
};
const snapshot = ' [ ["/", "' + hash('index') + '"], ["/posts/old/", "' + hash('old') + '"] ]\n';
const sources = [
  { id: '2', title: '乙', url: 'https://example.invalid/docs/b/', sourceKind: 'ai-assisted' },
  { id: '1', title: '甲', url: 'https://example.invalid/docs/a/', sourceKind: 'author' },
];
const fixtures = {
  bookmarks: page,
  readingMarks: { ...page, status: 'studied' },
  readingProgress: { ...page, progress: 0.375 },
  privateNotes: { ...page, note: "a'b\n多行" },
  textAnnotations: { ...page, type: 'underline', quote: '例', prefix: '', suffix: '', createdAt: ms },
  comments: {
    owner: 'alice', pathname: page.pathname, authorName: 'Reader', body: '', createdAt: ms,
    articleTitle: '', likeCount: 1, imageIds: ['commentImages'], authorImageUrl: 'https://example.invalid/p.png',
    importSource: 'github_discussion', externalId: 'ghi:1', sourceDiscussionNumber: 2,
    githubLogin: 'reader', githubUserId: 3, sourceUrl: 'https://example.invalid/1',
  },
  commentStats: { pathname: page.pathname, commentCount: 1, likeCount: 1 },
  articleLikes: { pathname: page.pathname, owner: 'alice', importSource: 'giscus' },
  commentLikes: { commentId: 'comments', owner: 'reader' },
  consultationThreads: {
    owner: 'alice', title: '咨询', status: 'replied', createdAt: ms, updatedAt: ms, requestId: 'r1',
  },
  consultationMessages: {
    threadId: 'consultationThreads', sender: 'member', content: '问题', createdAt: ms,
    requestId: 'r1', senderIdentity: 'alice', imageIds: [],
  },
  commentImages: {
    owner: 'alice', storageId: 'storage', contentType: 'image/png', size: 4, purpose: 'comment',
    createdAt: ms, commentId: 'comments',
  },
  notifications: { recipient: 'reader', kind: 'comment_reply', createdAt: ms, commentId: 'gone', readAt: 0 },
  emailPreferences: {
    owner: 'alice', enabled: true, commentReply: false, likes: false, newComment: true,
    newsletter: true, unsubscribeToken: 'fixture', cachedEmail: '', updatedAt: ms, emailDisabledAt: 0,
    resendContactId: 'contact', resendLastSyncedAt: ms, resendOutboundSyncAt: 0,
  },
  emailSendLog: {
    recipient: '', email: '', status: 'skipped', notificationId: 'former', createdAt: ms,
    providerMessageId: 'provider', resendId: 'historical', reason: '', idempotencyKey: 'test',
  },
  emailThreadThrottle: { recipient: 'alice', threadKey: 'reply:p', lastSentAt: ms },
  assistantConversations: { owner: 'alice', threadId: 'thread', title: '问答', createdAt: ms, updatedAt: ms },
  assistantRuns: {
    conversationId: 'assistantConversations', owner: 'alice', requestId: 'request', promptMessageId: 'prompt',
    promptOrder: 0, status: 'completed', sources, createdAt: ms, deadlineAt: ms + 120_000,
    completedAt: ms + 10, streamId: 'old', phase: 'writing', toolCalls: 2, quote: '',
  },
  indexNow: { host: 'example.invalid', key: 'fixture', snapshot, lease: '', expires: 0, status: 'baseline', count: 0, updatedAt: ms },
};

const doc = (name, patch) => ({ _id: name, _creationTime: ms + 0.125, ...fixtures[name], ...patch });
const project = (name, patch) => toApplicationRow(name, doc(name, patch), name === 'commentImages' ? attachment : undefined);
const reject = fn => assert.throws(fn, error => error.message === 'SNAPSHOT_PROJECTION_INVALID'
  && error.cause === undefined && !error.stack.includes('secret-fixture'));
const badSource = (name, patch) => reject(() => project(name, patch));
const badRow = (name, patch) => reject(() => fromApplicationRow(name, { ...project(name), ...patch }));

test('each of the 19 source records survives a real STRICT SQLite insert and read with every target column', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('PRAGMA foreign_keys=ON');
  db.exec(readFileSync(new URL('../migrations/0002_application.sql', import.meta.url), 'utf8'));
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name);
  assert.equal(tables.length, 19);
  assert.deepEqual(tables.sort(), Object.values(applicationTables).sort());
  assert.deepEqual(Object.keys(applicationTables).sort(), Object.keys(fixtures).sort());
  for (const [name, fields] of Object.entries(fixtures)) {
    const target = applicationTables[name];
    const original = structuredClone(fields);
    const source = doc(name);
    const row = project(name);
    const schema = db.prepare('SELECT name FROM pragma_table_info(?)').all(target).map(c => c.name);
    assert.deepEqual(Object.keys(row).sort(), schema.slice().sort(), name);
    assert.equal(row.creation_time, ms + 0.125);
    db.prepare('INSERT INTO ' + target + ' (' + schema.join(',') + ') VALUES (' + schema.map(() => '?').join(',') + ')')
      .run(...schema.map(column => row[column]));
    const saved = db.prepare('SELECT * FROM ' + target).get();
    assert.deepEqual({ ...saved }, row, name);
    assert.deepEqual(fromApplicationRow(name, saved), source, name);
    assert.deepEqual(fields, original);
    for (const column of schema) {
      const partial = { ...saved };
      delete partial[column];
      reject(() => fromApplicationRow(name, partial));
    }
    badSource(name, { additional: 'secret-fixture' });
    badRow(name, { additional: 'secret-fixture' });
  }
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('missing values, false, empty strings, zero, tombstones and ordered arrays stay distinct', () => {
  assert.equal(project('articleLikes').created_at, null);
  assert.equal(project('articleLikes').title, null);
  assert.equal(project('notifications').read_at, 0);
  assert.equal(project('comments').article_title, '');
  const deleted = doc('comments', { deletedAt: 0, authorName: '', body: '', imageIds: [], likeCount: 0 });
  delete deleted.authorImageUrl;
  assert.deepEqual(fromApplicationRow('comments', toApplicationRow('comments', deleted)), deleted);
  const message = doc('consultationMessages');
  delete message.imageIds;
  assert.equal(toApplicationRow('consultationMessages', message).image_ids, null);
  for (const list of [[], ['b', 'a']]) {
    const object = { ...message, imageIds: list };
    const row = toApplicationRow('consultationMessages', object);
    assert.equal(row.image_ids, JSON.stringify(list));
    assert.deepEqual(fromApplicationRow('consultationMessages', row), object);
  }
  assert.equal(project('assistantRuns').sources, JSON.stringify(sources));
  assert.equal(project('emailPreferences').comment_reply, 0);
  assert.equal(project('emailPreferences').enabled, 1);
  assert.equal(project('emailSendLog').provider_message_id, 'provider');
});

test('deletion keeps provenance and old parent links, and blocks unredacted bodies in both directions', () => {
  const tombstone = doc('comments', {
    parentId: 'former-parent', deletedAt: ms, body: '', authorName: '', imageIds: [], likeCount: 0,
  });
  delete tombstone.authorImageUrl;
  const row = toApplicationRow('comments', tombstone);
  assert.equal(row.parent_id, 'former-parent');
  assert.equal(row.github_login, 'reader');
  for (const [sourceField, column, value] of [
    ['body', 'body', 'secret-fixture'], ['authorName', 'author_name', 'alice'],
    ['authorImageUrl', 'author_image_url', 'https://example.invalid/avatar'],
    ['imageIds', 'image_ids', ['image']], ['likeCount', 'like_count', 1],
  ]) {
    reject(() => toApplicationRow('comments', { ...tombstone, [sourceField]: value }));
    reject(() => fromApplicationRow('comments', {
      ...row, [column]: Array.isArray(value) ? JSON.stringify(value) : value,
    }));
  }
  delete tombstone.imageIds;
  delete tombstone.likeCount;
  assert.deepEqual(fromApplicationRow('comments', toApplicationRow('comments', tombstone)), tombstone);
});

test('only reviewed historical email keys round-trip through legacy_fields', () => {
  const expected = {
    emailPreferences: { resendContactId: 'contact', resendLastSyncedAt: ms, resendOutboundSyncAt: 0 },
    emailSendLog: { resendId: 'historical' },
  };
  for (const [name, extras] of Object.entries(expected)) {
    const current = doc(name);
    for (const key of Object.keys(extras)) delete current[key];
    assert.deepEqual(JSON.parse(project(name).legacy_fields), extras);
    assert.equal(toApplicationRow(name, current).legacy_fields, null);
    assert.deepEqual(fromApplicationRow(name, toApplicationRow(name, current)), current);
    for (const legacy_fields of ['{}', '[]', 'null', '{"owner":"x"}', '{"__proto__":"x"}',
      '{"resendId":"a","resendId":"b"}', '{"secret-fixture":null}', 'not JSON']) {
      badRow(name, { legacy_fields });
    }
  }
  badSource('emailPreferences', { resendLastSyncedAt: 1.5 });
  badSource('emailSendLog', { resendId: 123 });
  badSource('emailPreferences', { resendId: 'wrong-table' });
  badSource('emailSendLog', { resendContactId: 'wrong-table' });
});

test('unsafe values and malformed SQL or document shapes are blocked without leaking parser diagnostics', () => {
  for (const name of ['constructor', '__proto__', 'agent', 'comment_images']) {
    reject(() => toApplicationRow(name, {}));
    reject(() => fromApplicationRow(name, {}));
  }
  const reader = doc('bookmarks');
  delete reader.title;
  reject(() => toApplicationRow('bookmarks', reader));
  for (const value of [null, undefined, 0, {}, '\0', '\ud800']) badSource('articleLikes', { title: value });
  for (const value of [Infinity, NaN, -0, 2 ** 53, 123n, '123']) {
    badSource('bookmarks', { _creationTime: value });
    badRow('bookmarks', { creation_time: value });
  }
  badSource('privateNotes', { updatedAt: ms + 0.5 });
  badRow('notifications', { read_at: ms + 0.25 });
  badRow('emailPreferences', { enabled: 2 });
  badRow('emailPreferences', { enabled: false });
  badSource('emailPreferences', { likes: 1 });
  badSource('comments', { parentId: 'comments' });
  badSource('commentStats', { likeCount: -1 });
  badSource('readingMarks', { status: 'unknown' });
  badSource('readingProgress', { progress: 1.1 });
  badSource('assistantRuns', { phase: 'secret-fixture' });
  badSource('consultationMessages', { sender: 'admin' });
  badSource('articleLikes', { importSource: 'other' });
  const hidden = Object.defineProperty(doc('bookmarks'), 'other', { value: 'hidden' });
  reject(() => toApplicationRow('bookmarks', hidden));
  let read = false;
  const accessor = Object.defineProperty(project('bookmarks'), 'owner', { get() { read = true; } });
  reject(() => fromApplicationRow('bookmarks', accessor));
  assert.equal(read, false);
});

test('array structure, unique entries and the exact source fields are checked in both directions', () => {
  for (const imageIds of [null, {}, [1], [null], [''], ['x', 'x'], new Array(1),
    Object.assign(['a'], { extra: true }), ['1', '2', '3', '4', '5']]) {
    badSource('comments', { imageIds });
  }
  for (const entries of [null, [{}], [sources[0], sources[0]], [{ ...sources[0], title: null }],
    [{ ...sources[0], extra: 'ignored' }], [{ ...sources[0], sourceKind: 'other' }]]) {
    badSource('assistantRuns', { sources: entries });
  }
  for (const image_ids of ['null', '[null]', '["x","x"]', '["x", "y"]', 'secret-fixture']) {
    badRow('comments', { image_ids });
  }
  badRow('assistantRuns', { sources: '[{"id":"a","id":"b","title":"t","url":"u","sourceKind":"author"}]' });
});

test('R2 metadata must be provided separately, bound to the root storage ID and preserved on read', () => {
  const image = doc('commentImages');
  const row = project('commentImages');
  assert.equal(row.object_key, attachment.object_key);
  assert.equal(row.sha256, attachment.sha256);
  reject(() => toApplicationRow('commentImages', image));
  reject(() => toApplicationRow('bookmarks', doc('bookmarks'), attachment));
  reject(() => toApplicationRow('commentImages', image, { ...attachment, extra: true }));
  badSource('commentImages', { storageId: 'other' });
  badSource('commentImages', { messageId: 'other' });
  badSource('commentImages', { size: 5 * 1024 * 1024 + 1 });
  badSource('commentImages', { contentType: 'image/svg+xml' });
  badRow('commentImages', { storage_id: null });
  badRow('commentImages', { object_key: attachment.object_key.replace('/s0/', '/../') });
  badRow('commentImages', { sha256: 'invalid' });
  const consultation = { ...image, purpose: 'consultation', messageId: 'm', threadId: 't' };
  delete consultation.commentId;
  const stored = toApplicationRow('commentImages', consultation, attachment);
  assert.deepEqual(fromApplicationRow('commentImages', stored), consultation);
  delete consultation.messageId;
  reject(() => toApplicationRow('commentImages', consultation, attachment));
});

test('IndexNow retains exact checkpoint bytes and rejects malformed or off-site pages', () => {
  assert.equal(project('indexNow').snapshot, snapshot);
  const make = path => JSON.stringify([[path, hash('page')]]);
  for (const value of ['[]', '[{}]', 'secret-fixture', JSON.stringify([['/x/', 'bad']]),
    JSON.stringify([['/x/', hash('x')], ['/x/', hash('x')]]),
    ...['//example.invalid/', '/a?x/', '/a#x/', '/a/../b/', '/a\\b/', '/missing'].map(make),
    make('/' + 'x'.repeat(900_000) + '/')]) {
    badSource('indexNow', { snapshot: value });
    badRow('indexNow', { snapshot: value });
  }
});
