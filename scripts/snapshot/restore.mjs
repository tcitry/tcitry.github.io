import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual as equal } from 'node:util';
import { applicationTables, fromApplicationRow, toApplicationRow } from './projection.mjs';
import { storageMap } from './storage-map.mjs';
import { openEmailToken, sealEmailToken } from '../../worker/lib/email-token.ts';

const originalMigrations = [
  '0001_environment.sql', '0002_application.sql', '0003_identity.sql',
  '0004_outbox.sql', '0005_rate_limits.sql', '0006_operation_receipts.sql',
];
export const migrations = [
  ...originalMigrations, '0007_attachment_lifecycle.sql', '0008_social.sql',
  '0009_email.sql', '0010_chat.sql', '0011_production_runtime.sql',
];
const sourceTable = 'attachment_sources';
const sourceKey = name => name === sourceTable ? 'object_key' : 'id';
const tableName = name => identifier(name === sourceTable ? sourceTable : applicationTables[name]);
const order = [
  'bookmarks', 'readingMarks', 'readingProgress', 'privateNotes', 'textAnnotations',
  'comments', 'commentLikes', 'articleLikes', 'commentStats',
  'consultationThreads', 'consultationMessages', 'commentImages',
  'assistantConversations', 'assistantRuns', 'notifications', 'emailPreferences',
  'emailSendLog', 'emailThreadThrottle', 'indexNow',
];
const imported = ['identity_map', 'legacy_identities', 'rate_limits'];
const effects = ['outbox', 'outbox_reviews', 'rate_limit_charges', 'operation_receipts'];
// Reserve room for the transaction guards and checkpoint. A large individual
// record gets its own transaction. Never fragment a logical application row.
const maxWrites = 96;
const maxBytes = 1_000_000;
const maxRowBytes = 1_900_000;
const pageSize = 32;
const checkpointSql = "CREATE TABLE import_checkpoint (\n" +
  "  id INTEGER PRIMARY KEY CHECK (id=1),\n" +
  "  batch TEXT NOT NULL,\n" +
  "  source_hash TEXT NOT NULL,\n" +
  "  manifest_hash TEXT NOT NULL,\n" +
  "  batches INTEGER NOT NULL CHECK (batches>=1),\n" +
  "  completed INTEGER NOT NULL CHECK (completed BETWEEN 1 AND batches)\n" +
  ") STRICT";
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
  const manifest = createHash('sha256').update(JSON.stringify([version, batch, sourceHash]))
    .update(readFileSync(new URL('./projection.mjs', import.meta.url)));
  let previous;
  for (const { key, body } of [...entries].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)) {
    check(typeof key === 'string' && typeof body === 'string' && previous !== key, 'INPUT');
    previous = key;
    manifest.update(JSON.stringify([key, body]));
    const parts = JSON.parse(key);
    check(Array.isArray(parts) && parts.length === 3 && parts.every(x => typeof x === 'string' && x)
      && JSON.stringify(parts) === key, 'INPUT');
    const [group, name, id] = parts;
    if (group !== 'root' || ['_schema', '_tables', '_storage', 'migrationBarrier'].includes(name)) continue;
    check(Object.hasOwn(records, name) && !records[name].has(id), 'INPUT');
    rows++;
    const doc = document(body);
    check(doc?._id === id, 'INPUT');
    let attachment;
    if (name === 'commentImages') {
      attachment = attachments?.get(doc.storageId);
      check(attachment?.object_key?.startsWith('snapshot/' + batch + '/'), 'ATTACHMENT');
    }
    const row = toApplicationRow(name, doc, attachment);
    // Never adopt a checkpoint while the source can still complete its
    // submission. An expired lease is archived verbatim, not reset locally.
    if (name==='indexNow') check(row.expires>=0 && row.expires<=Date.now(), 'ACTIVE_INDEXNOW_LEASE');
    check(row.id === id && equal(fromApplicationRow(name, row), doc), 'PROJECTION');
    records[name].set(id, { doc, row });
  }
  return { records, rows, manifest, batch, sourceHash };
}

function sortedComments(comments) {
  const sorted = [];
  const seen = new Set();
  for (const { row } of comments.values()) {
    const path = [];
    const pending = new Set();
    let current = row;
    while (!seen.has(current.id)) {
      check(!pending.has(current.id), 'COMMENT_GRAPH');
      pending.add(current.id);
      path.push(current);
      if (current.parent_id === null) break;
      const parent = comments.get(current.parent_id)?.row;
      check(parent?.pathname === current.pathname, 'COMMENT_GRAPH');
      current = parent;
    }
    while (path.length) {
      const next = path.pop();
      seen.add(next.id);
      sorted.push(next);
    }
  }
  return sorted;
}

// These references are stored in arrays or derived counters, outside SQLite's
// regular foreign keys. Missing historical counters remain missing.
function checkAssociations(records) {
  function counts(table, field, include = () => true) {
    const totals = new Map();
    for (const {doc} of table.values()) {
      if (include(doc)) totals.set(doc[field], (totals.get(doc[field]) ?? 0) + 1);
    }
    return key => totals.get(key) ?? 0;
  }
  const comments = counts(records.comments, 'pathname', c => c.deletedAt === undefined);
  const likes = counts(records.articleLikes, 'pathname');
  const hearts = counts(records.commentLikes, 'commentId');
  for (const {doc} of records.commentStats.values()) {
    check(doc.commentCount === comments(doc.pathname) && doc.likeCount === likes(doc.pathname), 'COUNTERS');
  }
  for (const {doc} of records.comments.values()) {
    if (doc.deletedAt === undefined && doc.likeCount !== undefined) {
      check(doc.likeCount === hearts(doc._id), 'COUNTERS');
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

function statements(records, storage) {
  const writes = [];
  const pointers = [];
  const active = status => status === 'running' || status === 'queued';
  for (const name of storage ? [sourceTable, ...order] : order) {
    const rows = name === sourceTable ? storage.rows : name === 'comments' ? sortedComments(records.comments)
      : [...records[name].values()].map(item => item.row);
    const table = tableName(name);
    const seals = [];
    for (const original of rows) {
      const row = { ...original };
      if (name === 'comments' && row.deleted_at !== null) {
        seals.push({name, row: original, sql: 'UPDATE comments SET deleted_at=? WHERE id=? AND deleted_at IS NULL',
          values: [row.deleted_at, row.id]});
        row.deleted_at = null;
      }
      if (name === 'assistantConversations' && row.active_run_id !== null) {
        const run = records.assistantRuns.get(row.active_run_id)?.row;
        check(run && run.conversation_id === row.id && active(run.status), 'ACTIVE_RUN');
        pointers.push({name, row: original,
          sql: 'UPDATE assistant_conversations SET active_run_id=? WHERE id=? AND active_run_id IS NULL',
          values: [row.active_run_id, row.id]});
        row.active_run_id = null;
      }
      if (name === 'assistantRuns' && active(row.status)) {
        check(records.assistantConversations.get(row.conversation_id)?.row.active_run_id === row.id, 'ACTIVE_RUN');
      }
      const columns = Object.keys(row);
      const sql = 'INSERT INTO ' + table + ' (' + columns.map(identifier).join(',') +
        ') VALUES (' + columns.map(() => '?').join(',') + ')';
      writes.push({name, row, sql, values: Object.values(row)});
    }
    for (const seal of seals) writes.push(seal);
    if (name === 'assistantRuns') for (const pointer of pointers) writes.push(pointer);
  }
  return writes;
}

async function planFor(db, snapshot, attachments, checkpoint, objects, emailKey, verifyOnly) {
  const storage = objects && storageMap(snapshot, objects);
  const { records, rows, manifest, batch, sourceHash } = project(snapshot, storage?.imageMap ?? attachments);
  checkAssociations(records);
  const secured = !!await db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='email_runtime'").first();
  if (records.emailPreferences.size) {
    // A sealed legacy recovery remains verifiable. New copies require the
    // protected layout even when the original application stored raw tokens.
    check(secured || verifyOnly, 'EMAIL_SCHEMA');
    if (secured) {
      check(typeof emailKey==='string' && /^[a-f0-9]{64}$/.test(emailKey),'EMAIL_KEY');
      const env = { EMAIL_TOKEN_KEY:emailKey };
      for (const {row} of records.emailPreferences.values()) {
        const saved = await db.prepare('SELECT unsubscribe_token FROM email_preferences WHERE id=?')
          .bind(row.id).first();
        const raw = row.unsubscribe_token;
        const envelope = saved ? saved.unsubscribe_token : await sealEmailToken(env,row.owner,raw);
        check(await openEmailToken(env,row.owner,envelope)===raw,'EMAIL_TOKEN');
        row.unsubscribe_token = envelope;
      }
    }
  }
  const batches = [];
  let bytes = 0;
  for (const write of statements(records, storage)) {
    const data = JSON.stringify([write.sql, write.values]);
    const length = Buffer.byteLength(data);
    check(write.values.reduce((sum, value) => sum + (typeof value === 'string'
      ? Buffer.byteLength(value) : 8), 0) <= maxRowBytes, 'LIMIT');
    if (!batches.length || batches.at(-1).length >= maxWrites || bytes + length > maxBytes) {
      batches.push([]);
      manifest.update('\n');
      bytes = 0;
    }
    batches.at(-1).push(write);
    // Random nonces for uncommitted inserts must not invalidate a resumable
    // plan. The source hash covers every original field. Pin the keyed digest
    // here and authenticate every persisted envelope before reusing it.
    if (secured && write.name==='emailPreferences') {
      manifest.update(JSON.stringify([write.sql,write.row.id,write.row.unsubscribe_token.slice(0,67)]));
    } else manifest.update(data);
    bytes += length;
  }
  if (checkpoint && !batches.length) batches.push([]);
  return { rows, batches, batch, sourceHash, hash: manifest.digest('hex'), mapsStorage: !!storage,
    checkpoint: checkpoint || batches.length > 1 };
}

const schemaSql = "SELECT type,name,sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' " +
  "AND NOT (type='table' AND name IN ('_cf_KV','_cf_METADATA','d1_migrations')) ORDER BY name";
const policySql = 'SELECT * FROM rate_limit_policies ORDER BY name';
const historySql = 'SELECT name FROM d1_migrations ORDER BY id';
const hasHistory = "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='d1_migrations'";
const plain = rows => rows.map(row => ({ ...row }));

// These are bound values, not interpolated SQL. A schema, policy or migration
// change between the initial comparison and any transaction aborts the batch.
function signature(query, fields) {
  return "(SELECT json_group_array(json_array(" + fields + ")) FROM (" + query + "))";
}
async function checkSchema(db, checkpoint, mapsStorage, plan, auditImported = false) {
  const reference = new DatabaseSync(':memory:');
  try {
    reference.exec('PRAGMA foreign_keys=ON; PRAGMA temp_store=MEMORY');
    const social = mapsStorage && await db.prepare(
      "SELECT sql FROM sqlite_schema WHERE type='table' AND name='social_runtime'").first();
    const mail = social && await db.prepare(
      "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='email_runtime'").first();
    const chat = mail && await db.prepare(
      "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='chat_directory'").first();
    const prodRuntime = chat && typeof social.sql === 'string' && social.sql.includes("'production'");
    const expectedMigrations = !mapsStorage ? originalMigrations : migrations.slice(0, prodRuntime ? 11 : chat ? 10 : mail ? 9 : social ? 8 : 7);
    for (const name of expectedMigrations) reference.exec(readFileSync(new URL('../../migrations/' + name, import.meta.url), 'utf8'));
    if (checkpoint) reference.exec(checkpointSql);
    const clauses = [];
    const params = [];
    if (social) {
      for (const name of ['social_runtime', 'social_pending', 'social_import_batches',
        ...(chat && !auditImported ? ['chat_directory'] : []),
        ...(mail ? ['email_runtime','email_reply_versions','email_unsubscribe_inbox','email_unsubscribe_progress'] : [])]) {
        const empty = 'NOT EXISTS (SELECT 1 FROM ' + name + ')';
        check((await db.prepare('SELECT ' + empty + ' AS ok').first())?.ok === 1, 'NOT_ISOLATED');
        clauses.push(empty);
      }
    }
    for (const [query, columns] of [[schemaSql, 'type,name,sql'], [policySql, 'name,per_minute,capacity']]) {
      const expected = plain(reference.prepare(query).all());
      check(equal(plain((await db.prepare(query).all()).results), expected), 'SCHEMA');
      const value = signature(query, columns);
      clauses.push(value + '=?');
      params.push(reference.prepare('SELECT ' + value + ' AS data').get().data);
    }
    if (await db.prepare(hasHistory).first()) {
      const history = await db.prepare(historySql).all();
      check(equal(history.results.map(row => row.name), expectedMigrations), 'SCHEMA');
      clauses.push(signature(historySql, 'name') + '=?');
      params.push(JSON.stringify(expectedMigrations.map(name => [name])));
    } else {
      clauses.push('NOT EXISTS (' + hasHistory + ')');
    }
    check((await db.prepare('PRAGMA foreign_keys').first())?.foreign_keys === 1, 'FOREIGN_KEYS');
    // Preflight the full graph before taking the first irreversible step in a
    // multi-transaction restore. Late uniqueness and FK failures stay local.
    if (plan?.batches.length > 1) {
      const prepared = new Map();
      for (const batch of plan.batches) {
        for (const { sql, values } of batch) {
          if (!prepared.has(sql)) prepared.set(sql, reference.prepare(sql));
          check(prepared.get(sql).run(...values).changes === 1, 'MISMATCH');
        }
      }
    }
    return { checkpoint, clauses, params };
  } finally {
    reference.close();
  }
}

function readySql(mapsStorage, allowImportedState = false, stage = 'dev') {
  check(['dev', 'preview', 'production'].includes(stage), 'INPUT');
  const empty = allowImportedState ? effects : [...effects, ...imported];
  return ["EXISTS (SELECT 1 FROM backend_environment WHERE id=1 AND stage='" + stage + "')",
    ...(mapsStorage ? ['NOT EXISTS (SELECT 1 FROM attachment_uploads)'] : []),
    ...empty.map(name => 'NOT EXISTS (SELECT 1 FROM ' + identifier(name) + ')')].join(' AND ');
}

function prefixFor(plan, completed) {
  const prefix = Object.fromEntries(order.map(name => [name, new Map()]));
  if (plan.mapsStorage) prefix[sourceTable] = new Map();
  for (let i = 0; i < completed; i++) advance(prefix, plan.batches[i]);
  return prefix;
}

function advance(prefix, batch) {
  // The first write can be a redacted, not-yet-sealed parent or a conversation
  // without its active pointer. A subsequent update replaces that expectation.
  for (const { name, row } of batch) prefix[name].set(row[sourceKey(name)], row);
}

function cardinalities(prefix) {
  return Object.keys(prefix).map(name => '(SELECT count(*) FROM ' + tableName(name) + ')=' +
    prefix[name].size).join(' AND ');
}

const checkpointFields = plan => [plan.batch, plan.sourceHash, plan.hash, plan.batches.length];
async function readCheckpoint(db, plan) {
  const saved = await db.prepare('SELECT * FROM import_checkpoint WHERE id=1').first();
  if (!saved) return 0;
  check(equal([saved.batch, saved.source_hash, saved.manifest_hash, saved.batches], checkpointFields(plan))
    && Number.isInteger(saved.completed) && saved.completed > 0 && saved.completed <= plan.batches.length, 'CONFLICT');
  return saved.completed;
}

function guard(db, schema, plan, prefix, completed, stage) {
  const clauses = [readySql(plan.mapsStorage, false, stage), cardinalities(prefix), ...schema.clauses];
  const params = [...schema.params];
  if (schema.checkpoint) {
    if (completed) {
      clauses.push('EXISTS (SELECT 1 FROM import_checkpoint WHERE id=1 AND batch=? AND source_hash=? ' +
        'AND manifest_hash=? AND batches=? AND completed=?)');
      params.push(...checkpointFields(plan), completed);
    } else clauses.push('NOT EXISTS (SELECT 1 FROM import_checkpoint)');
  }
  // Any failed condition raises inside the same transaction as the writes.
  return db.prepare("INSERT INTO backend_environment(id,stage) SELECT 0,'dev' WHERE NOT (" +
    clauses.join(' AND ') + ')').bind(...params);
}

async function verify(db, prefix, allowImportedState, stage) {
  check((await db.prepare('SELECT (' + readySql(!!prefix[sourceTable], allowImportedState, stage) + ') AS ok').first())?.ok === 1, 'NOT_ISOLATED');
  check((await db.prepare('SELECT (' + cardinalities(prefix) + ') AS ok').first())?.ok === 1, 'MISMATCH');
  check((await db.prepare('PRAGMA foreign_key_check').all()).results.length === 0, 'FOREIGN_KEYS');
  for (const name of Object.keys(prefix)) {
    const expected = prefix[name];
    const ids = [...expected.keys()].sort();
    const table = tableName(name);
    const field = sourceKey(name);
    let cursor;
    for (let i = 0; i < ids.length;) {
      let limit = 0;
      let bytes = 0;
      while (i + limit < ids.length && limit < pageSize) {
        const length = Buffer.byteLength(JSON.stringify(expected.get(ids[i + limit])));
        if (limit && bytes + length > maxBytes) break;
        bytes += length;
        limit++;
      }
      const query = 'SELECT * FROM ' + table + (cursor ? ' WHERE ' + field + '>?' : '') + ' ORDER BY ' + field + ' LIMIT ?';
      const { results } = await db.prepare(query).bind(...(cursor ? [cursor, limit] : [limit])).all();
      check(results.length === limit, 'MISMATCH');
      for (const result of results) {
        cursor = ids[i++];
        check(equal(expected.get(cursor), { ...result }), 'MISMATCH');
      }
    }
  }
}

async function restore(db, plan, verifyOnly, allowImportedState, stage) {
  const { checkpoint } = plan;
  const tracked = Boolean(await db.prepare(
    "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='import_checkpoint'").first());
  check(!tracked || checkpoint, 'SCHEMA');
  let schema = await checkSchema(db, tracked, plan.mapsStorage, verifyOnly ? null : plan, verifyOnly && allowImportedState);
  const completed = tracked ? await readCheckpoint(db, plan) : 0;
  if (verifyOnly) {
    check(!checkpoint || completed === plan.batches.length, 'INCOMPLETE');
    await verify(db, prefixFor(plan, plan.batches.length), allowImportedState, stage);
    return;
  }

  const prefix = prefixFor(plan, completed);
  if (completed) {
    // Never infer progress by counting rows. Require every committed ID and
    // value to match the exact prefix, including deferred updates.
    await verify(db, prefix, false, stage);
    if (completed === plan.batches.length) return;
  } else {
    check((await db.prepare('SELECT (' + readySql(plan.mapsStorage, false, stage) + ' AND ' + cardinalities(prefix) +
      ') AS ok').first())?.ok === 1, 'NOT_ISOLATED');
    if (checkpoint && !tracked) {
      // Some bindings compile statements before the transaction. Create only
      // the verified empty table here. The first row commits with batch one.
      await db.batch([guard(db, schema, plan, prefix, 0, stage), db.prepare(checkpointSql)]);
      schema = await checkSchema(db, true, plan.mapsStorage);
    }
  }

  for (let i = completed; i < plan.batches.length; i++) {
    const batch = plan.batches[i];
    const commands = [guard(db, schema, plan, prefix, i, stage),
      ...batch.map(({ sql, values }) => db.prepare(sql).bind(...values))];
    if (checkpoint) {
      commands.push(i === 0
        ? db.prepare('INSERT INTO import_checkpoint VALUES(1,?,?,?,?,1)').bind(...checkpointFields(plan))
        : db.prepare('UPDATE import_checkpoint SET completed=? WHERE id=1').bind(i + 1));
    }
    await db.batch(commands);
    advance(prefix, batch);
  }
  await checkSchema(db, checkpoint, plan.mapsStorage);
  if (checkpoint) check(await readCheckpoint(db, plan) === plan.batches.length, 'INCOMPLETE');
  await verify(db, prefix, false, stage);
}

export async function restoreApplication(db, snapshot, options = {}) {
  try {
    check(options && typeof options === 'object' && [null, Object.prototype].includes(Object.getPrototypeOf(options))
      && Reflect.ownKeys(options).every(k =>
        ['verifyOnly', 'attachments', 'allowImportedState', 'checkpoint', 'objects', 'emailKey', 'stage'].includes(k)
        && Object.hasOwn(Object.getOwnPropertyDescriptor(options, k), 'value'))
      && (options.checkpoint === undefined || typeof options.checkpoint === 'boolean')
      && (options.verifyOnly === undefined || typeof options.verifyOnly === 'boolean')
      && (options.allowImportedState === undefined || typeof options.allowImportedState === 'boolean')
      && (options.stage === undefined || ['dev', 'preview', 'production'].includes(options.stage))
      && (!options.allowImportedState || options.verifyOnly === true)
      && (options.objects === undefined || (Array.isArray(options.objects) && options.attachments === undefined))
      && (options.attachments === undefined || options.attachments instanceof Map), 'INPUT');
    const stage = options.stage ?? 'dev';
    const plan = await planFor(db, snapshot, options.attachments, options.checkpoint === true,
      options.objects, options.emailKey, options.verifyOnly===true);
    await restore(db, plan, options.verifyOnly === true, options.allowImportedState === true, stage);
    return { rows: plan.rows, tables: order.length };
  } catch (error) {
    throw new Error(error instanceof RestoreError ? error.message : 'SNAPSHOT_RESTORE_FAILED');
  }
}
