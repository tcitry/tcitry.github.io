// The mapping is deliberately closed. Adding a field to either schema requires
// a reviewed codec here before a snapshot can be promoted to application rows.
import { createHash } from 'node:crypto';

function requireValid(condition) {
  if (!condition) throw Error('SNAPSHOT_PROJECTION_INVALID');
}

function record(value, allowed) {
  requireValid(value && typeof value === 'object' && !Array.isArray(value)
    && [null, Object.prototype].includes(Object.getPrototypeOf(value)));
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    requireValid(typeof key === 'string' && Object.hasOwn(allowed, key)
      && descriptor.enumerable && Object.hasOwn(descriptor, 'value'));
  }
}

function dense(values) {
  if (!Array.isArray(values) || Object.getPrototypeOf(values) !== Array.prototype
      || Reflect.ownKeys(values).length !== values.length + 1) return false;
  for (let i = 0; i < values.length; i++) {
    const property = Object.getOwnPropertyDescriptor(values, i);
    if (!property?.enumerable || !Object.hasOwn(property, 'value')) return false;
  }
  return true;
}

const text = value => typeof value === 'string' && value.isWellFormed() && !value.includes('\0');
const requiredText = value => text(value) && value.length > 0;
const id = value => text(value) && /^[a-zA-Z0-9_-]{1,256}$/.test(value);
const real = value => Number.isFinite(value) && !Object.is(value, -0) && Math.abs(value) <= Number.MAX_SAFE_INTEGER;
const integer = value => real(value) && Number.isInteger(value);
const count = value => integer(value) && value >= 0;
const boolean = value => typeof value === 'boolean';
const oneOf = (...values) => value => values.includes(value);
const digest = value => text(value) && /^[a-f0-9]{64}$/.test(value);
const optional = validate => ({ validate });
const importSource = optional(oneOf('github_discussion', 'giscus'));
const imageIds = values => dense(values) && values.length <= 4
  && values.every(id) && new Set(values).size === values.length;

function sources(values) {
  const keys = new Set();
  const urls = new Set();
  return dense(values) && values.every(item => {
    record(item, { id: true, title: true, url: true, sourceKind: true });
    if (!requiredText(item.id) || !text(item.title) || !requiredText(item.url)
        || !['author', 'ai-assisted'].includes(item.sourceKind)
        || keys.has(item.id) || urls.has(item.url)) return false;
    keys.add(item.id);
    urls.add(item.url);
    return true;
  });
}

// Keep the checkpoint text byte-for-byte. Mirror convex/indexNow.ts pages()
// without contacting a host or deriving a URL from the snapshot's host field.
function checkpoint(value) {
  if (!text(value) || Buffer.byteLength(value) > 900_000) return false;
  const entries = JSON.parse(value);
  const paths = new Set();
  const origin = 'https://snapshot.invalid';
  return Array.isArray(entries) && entries.length > 0 && entries.every(pair => {
    if (!Array.isArray(pair) || pair.length !== 2) return false;
    const [path, hash] = pair;
    if (!text(path) || !path.startsWith('/') || !path.endsWith('/') || /[?#]/.test(path)
        || new URL(path, origin).href !== origin + path || paths.has(path) || !digest(hash)) return false;
    paths.add(path);
    return true;
  });
}

const page = { owner: requiredText, pathname: requiredText, title: text, updatedAt: integer };
const fields = {
  bookmarks: page,
  readingMarks: { ...page, status: oneOf('later', 'skimmed', 'read', 'studied') },
  readingProgress: { ...page, progress: value => real(value) && value >= 0 && value <= 1 },
  privateNotes: { ...page, note: text },
  textAnnotations: {
    owner: requiredText, pathname: requiredText, title: text, type: oneOf('underline', 'highlight', 'note'),
    quote: text, prefix: text, suffix: text, note: optional(text), createdAt: integer, updatedAt: integer,
  },
  comments: {
    owner: requiredText, pathname: requiredText, authorName: text, body: text, createdAt: integer,
    articleTitle: optional(text), parentId: optional(id), deletedAt: optional(integer),
    likeCount: optional(count), imageIds: optional(imageIds), authorImageUrl: optional(text),
    importSource, externalId: optional(text), sourceDiscussionNumber: optional(integer),
    githubLogin: optional(text), githubUserId: optional(integer), sourceUrl: optional(text),
  },
  commentStats: { pathname: requiredText, commentCount: count, likeCount: count },
  articleLikes: {
    pathname: requiredText, owner: requiredText, title: optional(text), createdAt: optional(integer), importSource,
  },
  commentLikes: { commentId: id, owner: requiredText, importSource },
  consultationThreads: {
    owner: requiredText, title: text, status: oneOf('waiting', 'replied', 'closed'),
    createdAt: integer, updatedAt: integer, requestId: requiredText,
  },
  consultationMessages: {
    threadId: id, sender: oneOf('member', 'author'), content: text, createdAt: integer,
    requestId: requiredText, senderIdentity: requiredText, imageIds: optional(imageIds),
  },
  commentImages: {
    owner: requiredText, storageId: id, contentType: oneOf('image/jpeg', 'image/png', 'image/webp', 'image/gif'),
    size: value => count(value) && value >= 1 && value <= 5 * 1024 * 1024,
    purpose: oneOf('comment', 'consultation'), createdAt: integer,
    commentId: optional(id), threadId: optional(id), messageId: optional(id),
  },
  notifications: {
    recipient: requiredText, kind: oneOf('comment_reply', 'new_comment', 'consultation_reply', 'consultation_message'),
    createdAt: integer, readAt: optional(integer), commentId: optional(id), threadId: optional(id), messageId: optional(id),
  },
  emailPreferences: {
    owner: requiredText, enabled: boolean, commentReply: boolean, likes: boolean, newComment: boolean,
    newsletter: boolean, unsubscribeToken: requiredText, cachedEmail: optional(text),
    emailDisabledAt: optional(integer), updatedAt: integer,
  },
  emailSendLog: {
    notificationId: optional(id), recipient: text, email: text,
    status: oneOf('pending', 'queued', 'sent', 'skipped', 'failed'),
    providerMessageId: optional(text), reason: optional(text), idempotencyKey: optional(text), createdAt: integer,
  },
  emailThreadThrottle: { recipient: requiredText, threadKey: requiredText, lastSentAt: integer },
  assistantConversations: {
    owner: requiredText, threadId: id, title: text, createdAt: integer, updatedAt: integer, activeRunId: optional(id),
  },
  assistantRuns: {
    conversationId: id, owner: requiredText, requestId: requiredText, promptMessageId: id, promptOrder: count,
    status: oneOf('queued', 'running', 'completed', 'failed', 'canceled'), sources,
    createdAt: integer, deadlineAt: integer, completedAt: optional(integer), error: optional(text),
    streamId: optional(text), phase: optional(oneOf('thinking', 'searching', 'writing')),
    toolCalls: optional(count), quote: optional(text),
  },
  indexNow: {
    host: requiredText, key: requiredText, snapshot: checkpoint, lease: text,
    expires: integer, status: text, count, updatedAt: integer,
  },
};

// The only additional email fields in the old schema (before b7e6ec1f6).
const legacy = {
  emailPreferences: { resendContactId: text, resendLastSyncedAt: integer, resendOutboundSyncAt: integer },
  emailSendLog: { resendId: text },
};

const snake = key => key.replace(/[A-Z]/g, letter => '_' + letter.toLowerCase());
export const applicationTables = Object.freeze(Object.fromEntries(
  Object.keys(fields).map(name => [name, snake(name)]),
));

const schemas = new Map(Object.entries(fields).map(([name, table]) => {
  const current = { _id: id, _creationTime: real, ...table };
  const columns = Object.entries(current).map(([key, spec]) => ({
    key, column: key === '_id' ? 'id' : key === '_creationTime' ? 'creation_time' : snake(key),
    optional: typeof spec !== 'function', validate: spec.validate ?? spec,
  }));
  const sql = Object.fromEntries(columns.map(({ column }) => [column, true]));
  if (name === 'commentImages') Object.assign(sql, { object_key: true, sha256: true });
  if (legacy[name]) sql.legacy_fields = true;
  return [name, { columns, sql, allowed: { ...current, ...legacy[name] } }];
}));

function projectImage(row, attachment) {
  record(attachment, { object_key: true, sha256: true });
  const { object_key, sha256 } = attachment;
  const suffix = createHash('sha256').update(JSON.stringify(['root', row.storage_id])).digest('hex');
  requireValid(text(object_key) && /^snapshot\/[a-z0-9][a-z0-9-]{0,47}\/[a-f0-9]{64}$/.test(object_key)
    && object_key.endsWith('/' + suffix) && digest(sha256));
  requireValid(row.purpose === 'comment'
    ? row.message_id === null && row.thread_id === null
    : row.comment_id === null && (row.message_id === null) === (row.thread_id === null));
  row.object_key = object_key;
  row.sha256 = sha256;
}

function encode(name, doc, attachment) {
  const { columns, allowed } = schemas.get(name);
  record(doc, allowed);
  const row = {};
  for (const { key, column, optional, validate } of columns) {
    if (!Object.hasOwn(doc, key)) {
      requireValid(optional);
      row[column] = null;
      continue;
    }
    const value = doc[key];
    requireValid(validate(value));
    if (validate === boolean) row[column] = Number(value);
    else if (validate === imageIds || validate === sources) row[column] = JSON.stringify(value);
    else row[column] = value;
  }
  if (name === 'comments') {
    requireValid(row.parent_id !== row.id);
    // convex/comments.ts remove() clears public content. Quarantine a
    // non-redacted tombstone instead of silently rewriting the source.
    if (row.deleted_at !== null) {
      requireValid(row.body === '' && row.author_name === '' && row.author_image_url === null
        && (row.image_ids === null || row.image_ids === '[]')
        && (row.like_count === null || row.like_count === 0));
    }
  }
  if (name === 'commentImages') projectImage(row, attachment);
  else requireValid(attachment === undefined);
  if (legacy[name]) {
    const extra = {};
    for (const [key, validate] of Object.entries(legacy[name])) {
      if (Object.hasOwn(doc, key)) {
        requireValid(validate(doc[key]));
        extra[key] = doc[key];
      }
    }
    row.legacy_fields = Object.keys(extra).length ? JSON.stringify(extra) : null;
  }
  return row;
}

// Only commentImages needs a third argument, from previously verified R2 bytes.
// Never expose a parser diagnostic, original input or storage path in an error.
export function toApplicationRow(sourceTable, sourceDoc, attachment = undefined) {
  try {
    return encode(sourceTable, sourceDoc, attachment);
  } catch {
    throw Error('SNAPSHOT_PROJECTION_INVALID');
  }
}

export function fromApplicationRow(sourceTable, sqlRow) {
  try {
    const { columns, sql } = schemas.get(sourceTable);
    record(sqlRow, sql);
    requireValid(Object.keys(sql).length === Object.keys(sqlRow).length);
    const doc = {};
    for (const { key, column, optional, validate } of columns) {
      const value = sqlRow[column];
      if (optional && value === null) continue;
      if (validate === boolean) doc[key] = value === 1;
      else if (validate === imageIds || validate === sources) {
        requireValid(text(value));
        doc[key] = JSON.parse(value);
      } else doc[key] = value;
    }
    if (legacy[sourceTable] && sqlRow.legacy_fields !== null) {
      requireValid(text(sqlRow.legacy_fields));
      const extra = JSON.parse(sqlRow.legacy_fields);
      record(extra, legacy[sourceTable]);
      Object.assign(doc, extra);
    }
    const attachment = sourceTable === 'commentImages'
      ? { object_key: sqlRow.object_key, sha256: sqlRow.sha256 } : undefined;
    // A round trip checks optional nulls, 0/1 booleans and canonical JSON,
    // including duplicate JSON keys that JSON.parse alone would discard.
    const expected = encode(sourceTable, doc, attachment);
    for (const [column, value] of Object.entries(expected)) {
      requireValid(Object.is(sqlRow[column], value));
    }
    return doc;
  } catch {
    throw Error('SNAPSHOT_PROJECTION_INVALID');
  }
}
