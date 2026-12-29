import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual as equal } from 'node:util';
import { applicationTables, fromApplicationRow, toApplicationRow } from './projection.mjs';

const migrations = [
  '0001_environment.sql', '0002_application.sql', '0003_identity.sql',
  '0004_outbox.sql', '0005_rate_limits.sql', '0006_operation_receipts.sql',
];
const order = [
  'bookmarks', 'readingMarks', 'readingProgress', 'privateNotes', 'textAnnotations',
  'comments', 'commentLikes', 'articleLikes', 'commentStats',
  'consultationThreads', 'consultationMessages', 'commentImages',
  'assistantConversations', 'assistantRuns', 'notifications', 'emailPreferences',
  'emailSendLog', 'emailThreadThrottle', 'indexNow',
];
const empty = [
  'identity_map', 'legacy_identities', 'outbox', 'outbox_reviews',
  'rate_limits', 'rate_limit_charges', 'operation_receipts',
];
// Keep the bounded single-transaction rehearsal below 100 statements including
// the in-transaction guard. Larger archives stay staged pending a larger run.
const maxWrites = 96;
const maxBytes = 1_000_000;
class RestoreError extends Error {}
function check(ok, reason) {
  if (!ok) throw new RestoreError('SNAPSHOT_RESTORE_' + reason);
}
function identifier(value) {
  check(typeof value === 'string' && /^[a-z][a-z0-9_]*$/.test(value), 'SCHEMA');
  return '"' + value + '"';
}

// Compare base-10 values without treating a Python exponent or trailing .0
// as a change. JSON.parse alone silently rounds oversized inputs.
function decimal(text) {
  const [number, exponent = '0'] = text.split(/[eE]/);
  const [whole, fraction = ''] = number.replace(/^-/, '').split('.');
  const digits = (whole + fraction).replace(/^0+/, '');
  if (!digits) return '0';
  const significant = digits.replace(/0+$/, '');
  return [number.startsWith('-'), significant, Number(exponent) - fraction.length + digits.length - significant.length];
}
function document(body) {
  const value = JSON.parse(body);
  const normalized = body.replace(/"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:e[+-]?\d+)?/gi, token => {
    if (token.startsWith('"')) {
      const text = JSON.parse(token);
      check(text.isWellFormed() && !text.includes('\0'), 'LOSSY_JSON');
      return token;
    }
    const n = Number(token);
    check(Number.isFinite(n) && !Object.is(n, -0) && (!Number.isInteger(n) || Number.isSafeInteger(n))
      && equal(decimal(token), decimal(String(n))), 'LOSSY_JSON');
    return String(n);
  });
  // The archive produces compact JSON. A second occurrence of a property
  // would disappear in the parsed object, so compare the whole document.
  check(normalized === JSON.stringify(value), 'LOSSY_JSON');
  return value;
}

function project(snapshot, attachments) {
  const { batch, version, sourceHash, entries } = snapshot ?? {};
  check(version === 1 && typeof batch === 'string' && /^[a-z0-9][a-z0-9-]{0,47}$/.test(batch)
    && typeof sourceHash === 'string' && /^[a-f0-9]{64}$/.test(sourceHash) && Array.isArray(entries), 'INPUT');
  check(equal(Object.keys(applicationTables).sort(), [...order].sort()), 'SCHEMA');
  const records = Object.fromEntries(order.map(name => [name, new Map()]));
  let rows = 0;
  let bytes = 0;
  for (const { key, body } of entries) {
    const parts = JSON.parse(key);
    check(Array.isArray(parts) && parts.length === 3 && parts.every(x => typeof x === 'string' && x)
      && JSON.stringify(parts) === key, 'INPUT');
    const [group, name, id] = parts;
    if (group !== 'root' || ['_schema', '_tables', '_storage'].includes(name)) continue;
    check(Object.hasOwn(records, name) && !records[name].has(id) && typeof body === 'string', 'INPUT');
    bytes += Buffer.byteLength(body);
    check(++rows <= maxWrites && bytes <= maxBytes, 'LIMIT');
    const doc = document(body);
    check(doc?._id === id, 'INPUT');
    let attachment;
    if (name === 'commentImages') {
      attachment = attachments?.get(doc.storageId);
      check(attachment?.object_key?.startsWith('snapshot/' + batch + '/'), 'ATTACHMENT');
    }
    const row = toApplicationRow(name, doc, attachment);
    check(row.id === id && equal(fromApplicationRow(name, row), doc), 'PROJECTION');
    records[name].set(id, { doc, row });
  }
  return { records, rows };
}

function sortedComments(comments) {
  const sorted = [];
  const seen = new Set();
  const pending = new Set();
  function visit({ row }) {
    if (seen.has(row.id)) return;
    check(!pending.has(row.id), 'COMMENT_GRAPH');
    pending.add(row.id);
    if (row.parent_id !== null) {
      const parent = comments.get(row.parent_id);
      check(parent && parent.row.pathname === row.pathname, 'COMMENT_GRAPH');
      visit(parent);
    }
    if (row.deleted_at !== null) {
      check(row.body === '' && row.author_name === '' && !row.author_image_url
        && (row.image_ids === null || JSON.parse(row.image_ids).length === 0), 'TOMBSTONE');
    }
    pending.delete(row.id);
    seen.add(row.id);
    sorted.push(row);
  }
  for (const entry of comments.values()) visit(entry);
  return sorted;
}

// These references are stored in arrays or derived counters, outside SQLite's
// regular foreign keys. Missing historical counters remain missing.
function checkAssociations(records) {
  const count = (table, matches) => [...table.values()].filter(({doc}) => matches(doc)).length;
  for (const {doc} of records.commentStats.values()) {
    check(doc.commentCount === count(records.comments, c => c.pathname === doc.pathname && c.deletedAt === undefined)
      && doc.likeCount === count(records.articleLikes, a => a.pathname === doc.pathname), 'COUNTERS');
  }
  for (const {doc} of records.comments.values()) {
    if (doc.deletedAt === undefined && doc.likeCount !== undefined) {
      check(doc.likeCount === count(records.commentLikes, like => like.commentId === doc._id), 'COUNTERS');
    }
  }
  for (const [table, field] of [['comments', 'commentId'], ['consultationMessages', 'messageId']]) {
    for (const {doc} of records[table].values()) {
      for (const id of doc.imageIds ?? []) {
        check(records.commentImages.get(id)?.doc[field] === doc._id, 'IMAGE_BINDING');
      }
    }
    for (const {doc} of records.commentImages.values()) {
      if (doc[field] === undefined) continue;
      const target = records[table].get(doc[field])?.doc;
      check(target?.imageIds?.includes(doc._id) && target.deletedAt === undefined, 'IMAGE_BINDING');
    }
  }
}

function statements(records) {
  const writes = [];
  const pointers = [];
  const active = status => status === 'running' || status === 'queued';
  for (const name of order) {
    const rows = name === 'comments' ? sortedComments(records.comments)
      : [...records[name].values()].map(item => item.row);
    const table = identifier(applicationTables[name]);
    const seals = [];
    for (const original of rows) {
      const row = { ...original };
      if (name === 'comments' && row.deleted_at !== null) {
        seals.push(['UPDATE comments SET deleted_at=? WHERE id=? AND deleted_at IS NULL', [row.deleted_at, row.id]]);
        row.deleted_at = null;
      }
      if (name === 'assistantConversations' && row.active_run_id !== null) {
        const run = records.assistantRuns.get(row.active_run_id)?.row;
        check(run && run.conversation_id === row.id && active(run.status), 'ACTIVE_RUN');
        pointers.push(['UPDATE assistant_conversations SET active_run_id=? WHERE id=? AND active_run_id IS NULL',
          [row.active_run_id, row.id]]);
        row.active_run_id = null;
      }
      if (name === 'assistantRuns' && active(row.status)) {
        check(records.assistantConversations.get(row.conversation_id)?.row.active_run_id === row.id, 'ACTIVE_RUN');
      }
      const columns = Object.keys(row);
      const sql = 'INSERT INTO ' + table + ' (' + columns.map(identifier).join(',') +
        ') VALUES (' + columns.map(() => '?').join(',') + ')';
      writes.push([sql, Object.values(row)]);
    }
    writes.push(...seals);
    if (name === 'assistantRuns') writes.push(...pointers);
  }
  check(writes.length <= maxWrites && Buffer.byteLength(JSON.stringify(writes)) <= maxBytes, 'LIMIT');
  return writes;
}

const schemaSql = "SELECT type,name,sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' " +
  "AND NOT (type='table' AND name IN ('_cf_KV','_cf_METADATA','d1_migrations')) ORDER BY name";
const policySql = 'SELECT * FROM rate_limit_policies ORDER BY name';
const plain = rows => rows.map(row => ({ ...row }));
async function checkSchema(db) {
  // Build the reference locally. Never apply migrations to the target here.
  const reference = new DatabaseSync(':memory:');
  try {
    for (const name of migrations) reference.exec(readFileSync(new URL('../../migrations/' + name, import.meta.url), 'utf8'));
    for (const sql of [schemaSql, policySql]) {
      const expected = plain(reference.prepare(sql).all());
      check(equal(plain((await db.prepare(sql).all()).results), expected), 'SCHEMA');
    }
  } finally {
    reference.close();
  }
  if (await db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='d1_migrations'").first()) {
    const history = await db.prepare('SELECT name FROM d1_migrations ORDER BY id').all();
    check(equal(history.results.map(row => row.name), migrations), 'SCHEMA');
  }
  check((await db.prepare('PRAGMA foreign_keys').first())?.foreign_keys === 1, 'FOREIGN_KEYS');
}

function readySql(includeApplication) {
  const tables = includeApplication ? [...empty, ...Object.values(applicationTables)] : empty;
  return ["EXISTS (SELECT 1 FROM backend_environment WHERE id=1 AND stage='dev')",
    ...tables.map(name => 'NOT EXISTS (SELECT 1 FROM ' + identifier(name) + ')')].join(' AND ');
}

async function verify(db, records) {
  check((await db.prepare('SELECT (' + readySql(false) + ') AS ok').first())?.ok === 1, 'NOT_ISOLATED');
  check((await db.prepare('PRAGMA foreign_key_check').all()).results.length === 0, 'FOREIGN_KEYS');
  for (const name of order) {
    const expected = records[name];
    const table = identifier(applicationTables[name]);
    const { results } = await db.prepare('SELECT * FROM ' + table + ' LIMIT ?').bind(expected.size + 1).all();
    check(results.length === expected.size, 'MISMATCH');
    for (const result of results) {
      const row = { ...result };
      const source = expected.get(row.id);
      check(source && equal(source.row, row) && equal(fromApplicationRow(name, row), source.doc), 'MISMATCH');
    }
  }
}

// Small, isolated restore rehearsal only. The validated full snapshot stays in
// staging. A second restore must use a fresh dev database or verifyOnly mode.
export async function restoreApplication(db, snapshot, options = {}) {
  try {
    check(options && typeof options === 'object' && !Array.isArray(options)
      && Object.keys(options).every(k => ['verifyOnly', 'attachments'].includes(k))
      && (options.verifyOnly === undefined || typeof options.verifyOnly === 'boolean')
      && (options.attachments === undefined || options.attachments instanceof Map), 'INPUT');
    const { records, rows } = project(snapshot, options.attachments);
    checkAssociations(records);
    const writes = statements(records);
    await checkSchema(db);
    const condition = readySql(!options.verifyOnly);
    check((await db.prepare('SELECT (' + condition + ') AS ok').first())?.ok === 1, 'NOT_ISOLATED');
    if (!options.verifyOnly && writes.length) {
      // Recheck emptiness inside the transaction. A raced writer causes a
      // deliberately impossible environment insert, aborting the entire batch.
      const guard = db.prepare('INSERT INTO backend_environment(id,stage) SELECT 0,? WHERE NOT (' + condition + ')')
        .bind('dev');
      await db.batch([guard, ...writes.map(([sql, values]) => db.prepare(sql).bind(...values))]);
    }
    await verify(db, records);
    return { rows, tables: order.length };
  } catch (error) {
    throw new Error(error instanceof RestoreError ? error.message : 'SNAPSHOT_RESTORE_FAILED');
  }
}
