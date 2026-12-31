import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { prepareRateLimitSeed } from '../../worker/lib/rate-limits.ts';
import { stageObjects } from './objects.mjs';
import { storageMap } from './storage-map.mjs';
import { verifySocial } from './social.mjs';
import { stageSnapshot } from './stage.mjs';
import { restoreApplication } from './restore.mjs';
import { emailTokenDigest, openEmailToken } from '../../worker/lib/email-token.ts';

const sha = raw => createHash('sha256').update(raw).digest('hex');
const guard = ok => { if (!ok) throw Error('RECOVERY_MISMATCH'); };

// Read the sealed chunks through a separate cursor. The caller's archive is
// only an integrity oracle. Never project an unchecked prefix into the app.
async function materialize(db, snapshot) {
  await stageSnapshot(db, snapshot, { verifyOnly: true });
  const entries = [];
  let offset = 0;
  for (;;) {
    const { results } = await db.prepare('SELECT seq,entry_key,part,body FROM snapshot_chunks ' +
      'WHERE batch=? AND seq>=? ORDER BY seq LIMIT 16').bind(snapshot.batch, offset).all();
    for (const { seq, entry_key: key, part, body } of results) {
      guard(seq === offset++);
      if (part === 0) entries.push({ key, body });
      else {
        guard(entries.at(-1)?.key === key);
        entries.at(-1).body += body;
      }
    }
    if (results.length < 16) break;
  }
  const copy = { batch: snapshot.batch, version: snapshot.version, sourceHash: snapshot.sourceHash, entries };
  await stageSnapshot(db, copy, { verifyOnly: true });
  return copy;
}

function reconcile(source, target) {
  const map = entries => new Map(entries.map(({key,body}) => [key, sha(body)]));
  const before = map(source.entries);
  const after = map(target.entries);
  const tables = {};
  const ensure = (group, table) => tables[group + '.' + table] ??= {
    source: 0, restored: 0, missing: 0, extra: 0, changed: 0,
  };
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const [group, table, id] = JSON.parse(key);
    if (table === '_schema' || table === '_tables') {
      ensure(group, id);
      ensure(group, '_storage');
      guard(before.get(key) === after.get(key));
      continue;
    }
    const row = ensure(group, table);
    if (before.has(key)) row.source++;
    if (after.has(key)) row.restored++;
    if (!before.has(key)) row.extra++;
    else if (!after.has(key)) row.missing++;
    else if (before.get(key) !== after.get(key)) row.changed++;
  }
  guard(Object.values(tables).every(t => !t.missing && !t.extra && !t.changed));
  return tables;
}

function ownership(snapshot, issuer) {
  guard(typeof issuer === 'string' && new URL(issuer).origin === issuer && issuer.startsWith('https://'));
  const active = new Map(), legacy = new Map(), limits = new Map();
  const threads = new Map(), dialogs = new Map(), messages = [];
  const own = owner => {
    if (typeof owner === 'string' && owner.startsWith(issuer + '|')
        && /^user_[A-Za-z0-9_-]+$/.test(owner.slice(issuer.length + 1))) {
      active.set(owner, [issuer, owner.slice(issuer.length + 1), owner, 'import', 0]);
    } else if (typeof owner === 'string' && /^github:user:[0-9]+$/.test(owner)) {
      legacy.set(owner, [owner, 'github']);
    } else throw Error('UNRESOLVED_IDENTITY');
  };
  let underline = 0;
  for (const { key, body } of snapshot.entries) {
    const [group, table, id] = JSON.parse(key);
    if (table.startsWith('_')) continue;
    const doc = JSON.parse(body);
    guard(doc._id === id);
    if (group === 'root') {
      for (const field of ['owner', 'recipient', 'senderIdentity']) {
        if (!Object.hasOwn(doc, field)) continue;
        if (table==='emailSendLog' && field==='recipient' && doc[field]==='' &&
          (doc.status==='skipped' || (doc.status==='failed' && !doc.notificationId &&
            ['email.bounced','email.complained'].includes(doc.reason)))) continue;
        own(doc[field]);
      }
      if (table === 'assistantConversations') {
        guard(!dialogs.has(doc.threadId));
        dialogs.set(doc.threadId, doc.owner);
      }
      if (table === 'textAnnotations' && doc.type === 'underline') underline++;
    } else if (group === 'agent') {
      // Only a live application conversation establishes ownership. Component
      // remnants and credentials stay in the sealed snapshot.
      if (table === 'threads') threads.set(id, doc.userId);
      if (table === 'messages') messages.push(doc);
    } else {
      guard(group === 'rateLimiter' && table === 'rateLimits' && doc.shard === 0);
      own(doc.key);
      const name = JSON.stringify([doc.name, doc.key]);
      guard(!limits.has(name));
      limits.set(name, [doc.name, doc.key, doc.value, doc.ts]);
    }
  }
  for (const [id, user] of dialogs) guard(user && threads.get(id) === user);
  for (const m of messages) guard(threads.has(m.threadId) && (!m.userId || m.userId === threads.get(m.threadId)));
  return { active, legacy, limits, stats: { active: active.size, legacy: legacy.size, limits: limits.size,
    threads: threads.size, messages: messages.length, underline } };
}

// Only exact existing rows from this generation can be resumed. Validate all
// three sets before inserting anything, then read them back independently.
async function seed(db, model, verifyOnly, stage = 'dev') {
  guard(['dev', 'preview', 'production'].includes(stage));
  const pending = [];
  const collect = async (columns, expected, key, statement) => {
    const missing = new Map(expected);
    const [names, table] = columns.split(' FROM ');
    const fields = names.split(',');
    for (let offset = 0; ; offset += 100) {
      const { results } = await db.prepare('SELECT ' + names + ' FROM ' + table +
        ' ORDER BY 1,2 LIMIT 100 OFFSET ?').bind(offset).all();
      for (const row of results) {
        const index = key(row);
        guard(isDeepStrictEqual(missing.get(index), fields.map(name => row[name])));
        missing.delete(index);
      }
      if (results.length < 100) break;
    }
    guard(!verifyOnly || !missing.size);
    for (const values of missing.values()) pending.push(statement(values));
  };
  await collect('issuer,subject,owner,source,created_at FROM identity_map', model.active, r => r.owner,
    values => db.prepare('INSERT INTO identity_map VALUES(?,?,?,?,?)').bind(...values));
  await collect('owner,category FROM legacy_identities', model.legacy, r => r.owner,
    values => db.prepare('INSERT INTO legacy_identities VALUES(?,?)').bind(...values));
  await collect('name,owner,value,ts FROM rate_limits', model.limits, r => JSON.stringify([r.name, r.owner]),
    ([name, key, value, ts]) => prepareRateLimitSeed(db, { name, key, value, ts, shard: 0 }));
  for (let i = 0; i < pending.length; i += 50) {
    const check = db.prepare("INSERT INTO backend_environment(id,stage) SELECT 0,'" + stage + "' WHERE NOT (" +
      "EXISTS (SELECT 1 FROM backend_environment WHERE id=1 AND stage='" + stage + "') " +
      "AND EXISTS (SELECT 1 FROM import_checkpoint WHERE id=1 AND completed=batches) " +
      "AND NOT EXISTS (SELECT 1 FROM outbox) AND NOT EXISTS (SELECT 1 FROM outbox_reviews) " +
      "AND NOT EXISTS (SELECT 1 FROM operation_receipts) AND NOT EXISTS (SELECT 1 FROM rate_limit_charges))");
    await db.batch([check, ...pending.slice(i, i + 50)]);
  }
}

async function verifyEmail(db,snapshot,emailKey) {
  const counts = {preferences:0,disabled:0,logs:0,throttles:0};
  const env = {EMAIL_TOKEN_KEY:emailKey};
  for (const {key,body} of snapshot.entries) {
    const [group,table,id] = JSON.parse(key);
    if (group!=='root') continue;
    if (table==='emailSendLog') counts.logs++;
    if (table==='emailThreadThrottle') counts.throttles++;
    if (table!=='emailPreferences') continue;
    const doc=JSON.parse(body);
    const digest=await emailTokenDigest(env,doc.unsubscribeToken);
    const saved=await db.prepare("SELECT id,owner,unsubscribe_token FROM email_preferences "+
      "WHERE substr(unsubscribe_token,1,3)='v1.' AND substr(unsubscribe_token,4,64)=?").bind(digest).first();
    guard(saved?.id===id && saved.owner===doc.owner &&
      await openEmailToken(env,saved.owner,saved.unsubscribe_token)===doc.unsubscribeToken);
    counts.preferences++;
    if (doc.emailDisabledAt!==undefined) counts.disabled++;
  }
  return counts;
}

export async function recoverGeneration({ DB, APP, FILES }, { snapshot, objects, issuer, emailKey, stage = 'dev' }, verifyOnly = false) {
  guard(typeof verifyOnly === 'boolean' && DB !== APP && ['dev', 'preview', 'production'].includes(stage));
  guard((await APP.prepare('SELECT stage FROM backend_environment WHERE id=1').first())?.stage === stage);
  const model = ownership(snapshot, issuer);
  const indexed = await APP.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='attachment_sources'").first();
  const storage = storageMap(snapshot, objects);
  // Existing six-migration installations can still verify a sealed archive.
  // Never write files into a target lacking the namespace mapping.
  guard(indexed || verifyOnly || objects.length === 0);
  const media = indexed ? storage.media : undefined;
  const files = await stageObjects(FILES, snapshot.batch, objects, { verifyOnly, media });
  await stageSnapshot(DB, snapshot, { verifyOnly });
  const recovered = await materialize(DB, snapshot);
  const tables = reconcile(snapshot, recovered);
  const exists = await APP.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='import_checkpoint'").first();
  const done = exists && (await APP.prepare('SELECT completed=batches AS done FROM import_checkpoint WHERE id=1').first())?.done === 1;
  const options = indexed ? { objects, checkpoint: true, stage } : { attachments: storage.imageMap, checkpoint: true, stage };
  const mail = await APP.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='email_runtime'").first();
  if (mail) options.emailKey = emailKey;
  const audit = { ...options, verifyOnly: true, allowImportedState: true };
  await restoreApplication(APP, recovered, verifyOnly || done ? audit : options);
  if (!verifyOnly) await seed(APP, model, false, stage);
  await seed(APP, model, true, stage);
  const application = await restoreApplication(APP, recovered, audit);
  // Older sealed reports remain byte-identical. Reconcile their data too.
  const social = await verifySocial(APP, snapshot);
  const current = await APP.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='social_runtime'").first();
  await stageObjects(FILES, snapshot.batch, objects, { verifyOnly: true, media });
  const effects = await APP.prepare('SELECT (SELECT count(*) FROM outbox) AS outbox,' +
    '(SELECT count(*) FROM rate_limit_charges) AS charges,(SELECT count(*) FROM operation_receipts) AS receipts').first();
  guard(Object.values(effects).every(n => n === 0));
  return { tables, files, application, ...model.stats, effects, quarantined: 0,
    ...(current ? {social} : {}),
    ...(mail ? {email:await verifyEmail(APP,snapshot,emailKey)} : {}),
    ...(indexed && files.files ? { storage: storage.counts } : {}) };
}
