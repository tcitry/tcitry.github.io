// Maintenance of a private, offline development copy. No GitHub fetch, live
// service client, Wrangler login, production config or remote binding.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { lstat, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { articleStoragePath } from '../src/lib/article-storage-path.ts';
import { migrations } from './snapshot/restore.mjs';

class MaintenanceError extends Error {}
function check(ok, code = 'INVALID_INPUT') {
  if (!ok) throw new MaintenanceError(code);
}
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const migration = name => readFileSync(new URL('../migrations/' + name, import.meta.url), 'utf8');
const tables = ['comments','comment_stats','article_likes','comment_likes','social_import_batches','legacy_identities'];
const isolation = `EXISTS(SELECT 1 FROM backend_environment WHERE id=1 AND stage='dev')
  AND NOT EXISTS(SELECT 1 FROM social_runtime) AND NOT EXISTS(SELECT 1 FROM social_pending)
  AND NOT EXISTS(SELECT 1 FROM email_runtime) AND NOT EXISTS(SELECT 1 FROM email_unsubscribe_inbox)
  AND NOT EXISTS(SELECT 1 FROM email_unsubscribe_progress)
  AND NOT EXISTS(SELECT 1 FROM email_reply_versions)
  AND NOT EXISTS(SELECT 1 FROM chat_directory)
  AND NOT EXISTS(SELECT 1 FROM outbox) AND NOT EXISTS(SELECT 1 FROM operation_receipts)`;
const schema = `SELECT type,name,sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'
  AND NOT (type='table' AND name IN ('_cf_KV','_cf_METADATA','d1_migrations','import_checkpoint')) ORDER BY name`;
const jsonRows = (query, columns) => `(SELECT json_group_array(json_array(${columns})) FROM (${query}))`;

function fields(value, required, optional = []) {
  check(value && Object.getPrototypeOf(value) === Object.prototype &&
    required.every(k => Object.hasOwn(value,k)) && Object.keys(value).every(k => required.includes(k) || optional.includes(k)));
}

function text(value, max, body = false) {
  const invalid = body ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ud800-\udfff]/u
    : /[\u0000-\u001f\u007f\ud800-\udfff]/u;
  check(typeof value === 'string' && value.trim() && value.trim().length <= max && !invalid.test(value.trim()));
  return value.trim();
}

function pathname(value) {
  check(typeof value === 'string' && value.startsWith('/') && !value.includes('//') && value.length <= 1024 &&
    !/[\\?#\u0000-\u0020\u007f]/u.test(value));
  const path = '/' + value.split('/').filter(Boolean).map(segment => {
    let decoded;
    try { decoded = decodeURIComponent(segment); } catch { check(false); }
    check(decoded !== '.' && decoded !== '..' && !/[/\\?#\u0000-\u001f\u007f\ud800-\udfff]/u.test(decoded));
    return encodeURIComponent(decoded);
  }).join('/') + '/';
  check(path.length <= 1024 && (path === '/about/' || /^\/(docs|posts|weekly|links)\/.+\/$/.test(path)));
  return articleStoragePath(path);
}

function number(value, min = 1) {
  check(Number.isSafeInteger(value) && value >= min);
  return value;
}
function external(value) {
  check(typeof value === 'string' && /^[1-9][0-9]{0,19}$/.test(value));
  return value;
}
function owner(value) {
  check(typeof value === 'string' && /^github:user:[1-9][0-9]{0,19}$/.test(value));
  return value;
}

function normalize(payload) {
  const source = payload?.importSource;
  check(['github_discussion','giscus'].includes(source));
  if (Array.isArray(payload.rows)) {
    fields(payload, ['importSource','rows']);
    const rows = payload.rows.map(row => {
      fields(row, ['pathname','externalId','body','createdAt','parentExternalId','owner','authorName','sourceDiscussionNumber'],
        ['githubLogin','githubUserId','sourceUrl']);
      if ('githubUserId' in row) check(row.owner === 'github:user:' + number(row.githubUserId));
      if ('sourceUrl' in row) {
        const url = new URL(text(row.sourceUrl,2048));
        check(url.origin === 'https://github.com' && !url.username && !url.password && !url.search);
      }
      return { pathname:pathname(row.pathname), external_id:external(row.externalId), body:text(row.body,4000,true),
        created_at:number(row.createdAt,0), parent:row.parentExternalId === null ? null : external(row.parentExternalId),
        owner:owner(row.owner), author_name:text(row.authorName,80), source_discussion_number:number(row.sourceDiscussionNumber),
        github_login:'githubLogin' in row ? text(row.githubLogin,80) : null, github_user_id:row.githubUserId ?? null,
        source_url:row.sourceUrl ?? null, import_source:source };
    });
    return {source,operation:'comments',rows};
  }
  fields(payload, ['importSource','articleLikes','commentLikes']);
  check(Array.isArray(payload.articleLikes) && Array.isArray(payload.commentLikes));
  const articles = payload.articleLikes.map(row => {
    fields(row,['owner','pathname','createdAt'],['title']);
    return { pathname:pathname(row.pathname), owner:owner(row.owner), created_at:number(row.createdAt,0),
      title:'title' in row ? text(row.title,160) : null, import_source:source };
  });
  const likes = payload.commentLikes.map(row => {
    fields(row,['owner','externalId']);
    return { external:external(row.externalId), owner:owner(row.owner), import_source:source };
  });
  return {source,operation:'reactions',rows:[...articles,...likes]};
}

// The current site fits a small bounded inventory. Compare the same ordered
// SQL projections inside the D1 batch to close the read/modify/write race.
async function inventory(db) {
  const checkReady = await db.prepare('SELECT ' + isolation + ' AS ok').first();
  check(checkReady?.ok === 1, 'NOT_ISOLATED');
  const ref = new DatabaseSync(':memory:');
  const clauses = [isolation], args = [], data = {}, capacity = [];
  try {
    for (const name of migrations) ref.exec(migration(name));
    const structure = jsonRows(schema,'type,name,sql');
    const expected = ref.prepare('SELECT ' + structure + ' AS data').get().data;
    check((await db.prepare('SELECT ' + structure + ' AS data').first()).data === expected, 'SCHEMA_CHANGED');
    clauses.push(structure + '=?');
    args.push(expected);
    for (const table of tables) {
      const cols = ref.prepare('PRAGMA table_info(' + table + ')').all().map(c => c.name);
      const query = jsonRows('SELECT * FROM ' + table + ' ORDER BY ' + cols[0], cols.join(','));
      const raw = (await db.prepare('SELECT ' + query + ' AS data').first()).data;
      check(Buffer.byteLength(raw) <= 1_500_000, 'COPY_TOO_LARGE');
      data[table] = JSON.parse(raw).map(values => Object.fromEntries(cols.map((c,i) => [c,values[i]])));
      clauses.push(query + '=?');
      args.push(raw);
      // A successful apply must leave a copy small enough for its rollback.
      capacity.push('length(CAST(' + query + ' AS BLOB))<=1500000');
    }
  } finally { ref.close(); }
  return {data,clauses,args,capacity};
}

function guard(db, clauses, args) {
  return db.prepare("INSERT INTO backend_environment(id,stage) SELECT 0,'dev' WHERE NOT (" +
    clauses.join(' AND ') + ')').bind(...args);
}

function planRows(batch, normalized, data, stamp) {
  const existing = new Map(data.comments.filter(c => c.external_id).map(c => [c.external_id,c]));
  const pending = new Map(), seen = new Set(), planned = new Map();
  function add(table, key, fields, old) {
    const id = 'import-' + hash([batch,table,key]);
    const record = {...fields,id,creation_time:stamp};
    if (planned.has(id)) {
      check(hash(planned.get(id).fields) === hash(record), 'DUPLICATE_CONFLICT');
      return planned.get(id).fields;
    }
    planned.set(id, {table,fields:record,old});
    return record;
  }
  if (normalized.operation === 'comments') {
    for (const row of normalized.rows) {
      check(!pending.has(row.external_id), 'DUPLICATE_CONFLICT');
      pending.set(row.external_id,row);
    }
    const visit = key => {
      if (!pending.has(key)) return existing.get(key);
      check(!seen.has(key), 'PARENT_CYCLE');
      seen.add(key);
      const {parent,...row} = pending.get(key);
      const old = existing.get(key);
      const ancestor = parent && visit(parent);
      if (parent) check(ancestor && ancestor.pathname === row.pathname && ancestor.import_source &&
        (old || ancestor.deleted_at == null), 'PARENT_UNAVAILABLE');
      const parent_id = ancestor?.id ?? null;
      if (old) check(old.owner === row.owner && old.pathname === row.pathname && old.parent_id === parent_id &&
        old.import_source === row.import_source && old.source_discussion_number === row.source_discussion_number, 'SOURCE_CONFLICT');
      const plannedRow = add('comments',key,
        {...row,parent_id,like_count:0,deleted_at:null,author_image_url:null,article_title:null,image_ids:null},old);
      if (!old) existing.set(key, plannedRow);
      pending.delete(key);
      return existing.get(key);
    };
    for (const row of [...normalized.rows].sort((a,b) => a.created_at-b.created_at)) visit(row.external_id);
  } else {
    for (const row of normalized.rows) {
      if (row.pathname) {
        const prior = data.article_likes.find(l => l.pathname === row.pathname && l.owner === row.owner);
        add('article_likes',[row.pathname,row.owner],row,prior);
      } else {
        const parent = existing.get(row.external);
        check(parent && parent.import_source && parent.deleted_at === null, 'PARENT_UNAVAILABLE');
        const prior = data.comment_likes.find(l => l.comment_id === parent.id && l.owner === row.owner);
        add('comment_likes',[row.external,row.owner],{comment_id:parent.id,owner:row.owner,import_source:row.import_source},prior);
      }
    }
  }
  return Array.from(planned.values());
}

function changes(db, data, selected, manifest, rollback) {
  const statements = [];
  const paths = new Set(), targets = new Set(), identities = new Set();
  for (const {table,fields:row} of rollback ? [...selected].reverse() : selected) {
    if (row.pathname) paths.add(row.pathname);
    if (row.comment_id) targets.add(row.comment_id);
    if (rollback) {
      statements.push(db.prepare('DELETE FROM ' + table + ' WHERE id=? AND import_source=?').bind(row.id,row.import_source));
    } else {
      identities.add(row.owner);
      const cols = Object.keys(row);
      statements.push(db.prepare('INSERT INTO ' + table + '(' + cols.join(',') + ') VALUES(' +
        cols.map(()=>'?').join(',') + ')').bind(...Object.values(row)));
    }
  }
  for (const identity of identities) {
    const existing = data.legacy_identities.find(row => row.owner === identity);
    if (existing) check(existing.category === 'github', 'IDENTITY_CONFLICT');
    else statements.push(db.prepare("INSERT INTO legacy_identities VALUES(?,'github')").bind(identity));
  }
  for (const path of paths) {
    const counts = data.comment_stats.find(s => s.pathname === path);
    const comments = data.comments.filter(row => row.pathname === path);
    const likes = data.article_likes.filter(row => row.pathname === path);
    const visible = comments.filter(row => row.deleted_at === null).length;
    if (counts) check(counts.comment_count === visible && counts.like_count === likes.length, 'COUNTS_DRIFT');
    else check(!rollback && comments.length <= 500 && likes.length <= 500,'COUNTS_NOT_READY');
    const totals = `(SELECT count(*) FROM comments WHERE pathname=? AND deleted_at IS NULL),
      (SELECT count(*) FROM article_likes WHERE pathname=?)`;
    if (!counts) {
      const id = 'stats-' + hash([manifest.ids,path]);
      manifest.createdStats.push([id,visible,likes.length]);
      statements.push(db.prepare('INSERT INTO comment_stats VALUES(?,?,?,' + totals + ')')
        .bind(id,manifest.stamp,path,path,path));
    } else if (rollback && counts.creation_time === manifest.stamp &&
        manifest.createdStats.some(([id,c,l]) => id === counts.id &&
          c === visible - selected.filter(item => item.table === 'comments' && item.fields.pathname === path).length &&
          l === likes.length - selected.filter(item => item.table === 'article_likes' && item.fields.pathname === path).length)) {
      statements.push(db.prepare('DELETE FROM comment_stats WHERE id=?').bind(counts.id));
    } else {
      statements.push(db.prepare('UPDATE comment_stats SET (comment_count,like_count)=(' + totals + ') WHERE pathname=?')
        .bind(path,path,path));
    }
  }
  for (const id of targets) {
    const comment = data.comments.find(row => row.id === id);
    check((comment.like_count ?? 0) === data.comment_likes.filter(row => row.comment_id === id).length, 'COUNTS_DRIFT');
    if (!rollback && comment.like_count === null) manifest.nullLikes.push(id);
    const count = '(SELECT count(*) FROM comment_likes WHERE comment_id=?)';
    statements.push(db.prepare('UPDATE comments SET like_count=' +
      (rollback && manifest.nullLikes.includes(id) ? 'nullif(' + count + ',0)' : count) + ' WHERE id=?').bind(id,id));
  }
  return statements;
}

// The rollback manifest only identifies new records. Refuse to erase a
// subsequently edited row, a parent of a native reply, a notification target
// or a record with attachments or later likes. Never delete by source alone.
async function protectReferences(db, snapshot, ids) {
  const condition = `NOT EXISTS (
    WITH removed(id) AS (SELECT value FROM json_each(?))
    SELECT 1 FROM comments WHERE parent_id IN removed AND id NOT IN removed
    UNION ALL SELECT 1 FROM notifications WHERE comment_id IN removed
    UNION ALL SELECT 1 FROM comment_images WHERE comment_id IN removed
    UNION ALL SELECT 1 FROM comment_likes WHERE comment_id IN removed
  )`;
  const keys = JSON.stringify(ids);
  check((await db.prepare('SELECT ' + condition + ' AS ok').bind(keys).first()).ok === 1, 'HAS_REFERENCES');
  snapshot.clauses.push(condition);
  snapshot.args.push(keys);
}

async function run(db, mode, request) {
  check(['--dry-run','--apply','--rollback'].includes(mode));
  fields(request,['batch','payload'],['fingerprint']);
  const {batch,payload,fingerprint} = request;
  check(typeof batch === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(batch));
  const input = normalize(payload);
  check(input.rows.length > 0 && input.rows.length <= 30, 'BATCH_SIZE');
  const snapshot = await inventory(db);
  const { data,clauses,args } = snapshot;
  const previous = data.social_import_batches.find(row => row.batch === batch);
  const rollback = mode === '--rollback';
  check(!rollback || previous, 'BATCH_NOT_FOUND');
  const manifest = previous ? JSON.parse(previous.manifest) :
    { ids:[], createdStats:[], nullLikes:[], stamp:Date.now() };
  // Only the first execution chooses a timestamp. The approval binds the
  // normalized request and the precise subset selected by the simulation.
  const digest = () => hash([batch,input,manifest.ids,manifest.createdStats,manifest.nullLikes]);
  const report = (inserted,deleted,replay) => ({operation:input.operation,fingerprint:digest(),inserted,deleted,
    skipped:input.rows.length - inserted - deleted,replay});
  if (previous) {
    check(previous.fingerprint === digest() && previous.operation === input.operation && previous.source === input.source &&
      manifest.checksum === hash([previous.fingerprint,manifest.stamp]), 'BATCH_CONFLICT');
    check(mode === '--dry-run' || fingerprint === previous.fingerprint, 'APPROVAL_REQUIRED');
    if (previous.rolled_back) {
      check(rollback, 'BATCH_RETIRED');
      return report(0,0,true);
    }
  }
  const rows = planRows(batch,input,data,manifest.stamp);
  const selected = rows.filter(row => previous ? manifest.ids.includes(row.fields.id) : !row.old);
  if (!previous) manifest.ids = selected.map(row => row.fields.id);
  else {
    check(selected.length === manifest.ids.length, 'BATCH_CONFLICT');
    if (rollback && input.operation === 'comments') await protectReferences(db,snapshot,manifest.ids);
    for (const {fields,old} of selected) {
      check(old && Object.entries(fields).every(([k,v]) =>
        (!rollback && k === 'like_count') || old[k] === v), 'ROW_CHANGED');
    }
    if (!rollback) return report(0,0,true);
  }
  const statements = changes(db,data,selected,manifest,rollback);
  const approval = digest();
  if (mode === '--dry-run') return report(selected.length,0,false);
  check(fingerprint === approval, 'APPROVAL_REQUIRED');
  manifest.checksum = hash([approval,manifest.stamp]);
  const receipt = rollback
    ? db.prepare('UPDATE social_import_batches SET rolled_back=1 WHERE batch=? AND fingerprint=?').bind(batch,approval)
    : db.prepare('INSERT INTO social_import_batches VALUES(?,?,?,?,?,0)')
      .bind(batch,approval,input.source,input.operation,JSON.stringify(manifest));
  check(statements.length <= 94,'BATCH_SIZE');
  await db.batch([guard(db,clauses,args), ...statements, receipt, guard(db,snapshot.capacity,[])]);
  return report(rollback ? 0 : selected.length,rollback ? selected.length : 0,false);
}

export async function maintainSocial(db, mode, input) {
  try { return await run(db,mode,input); }
  catch (error) {
    // Never forward SQLite diagnostics, filesystem paths or input text.
    throw new MaintenanceError(error instanceof MaintenanceError ? error.message : 'MAINTENANCE_FAILED');
  }
}

async function privateCopy(directory) {
  check(typeof directory === 'string' && isAbsolute(directory) && await realpath(directory) === directory);
  const root = await lstat(directory);
  check(root.isDirectory() && root.uid === process.getuid() && !(root.mode & 0o077), 'INVALID_DIRECTORY');
  const entries = await readdir(directory);
  check(entries.includes('state') && !entries.some(name => ['generation','report.json.age'].includes(name)), 'INVALID_COPY');
  for (let current = directory; ; current = dirname(current)) {
    check(!(await readdir(current)).includes('.git'), 'INVALID_COPY');
    if (dirname(current) === current) break;
  }
  async function scan(path) {
    const stat = await lstat(path);
    check(stat.uid === root.uid && stat.dev === root.dev && !stat.isSymbolicLink(), 'INVALID_COPY');
    if (stat.isDirectory()) {
      for (const name of await readdir(path)) await scan(join(path,name));
    } else check(stat.isFile() && stat.nlink === 1, 'INVALID_COPY');
  }
  await scan(join(directory,'state'));
}

async function local(directory, selfTest, task) {
  if (!selfTest) await privateCopy(directory);
  const runtime = await mkdtemp(join(directory,'maintenance-'));
  const configPath = join(runtime,'wrangler.json');
  try {
    for (const key of Object.keys(process.env)) {
      if (!['PATH','LANG'].includes(key)) delete process.env[key];
    }
    Object.assign(process.env, { HOME:runtime, TMPDIR:runtime, XDG_CONFIG_HOME:runtime,
      WRANGLER_LOG_PATH:join(runtime,'wrangler.log'), CLOUDFLARE_DEV_REGISTRY_PATH:join(runtime,'registry'),
      WRANGLER_SEND_METRICS:'false', CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV:'false', CI:'1' });
    const {getPlatformProxy,unstable_splitSqlQuery} = await import('wrangler');
    await writeFile(configPath,JSON.stringify({
      name:'isolated-archive', compatibility_date:'2026-09-07', workers_dev:false,
      send_metrics:false, preview_urls:false, account_id:'offline-only', d1_databases:[{
        binding:'APP', database_name:'isolated-1', database_id:'00000000-0000-4000-8000-000000000002', remote:false,
      }],
    }), {flag:'wx',mode:0o600});
    const proxy = await getPlatformProxy({configPath,envFiles:[],remoteBindings:false,persist:{path:join(directory,'state')}});
    try {
      const db = proxy.env.APP;
      if (selfTest) {
        const commands = migrations.flatMap(name => unstable_splitSqlQuery(migration(name)).map(sql => db.prepare(sql)));
        await db.batch([...commands,db.prepare("INSERT INTO backend_environment VALUES(1,'dev')")]);
      }
      return await task(db);
    } finally { await proxy.dispose(); }
  } finally { await rm(runtime,{recursive:true,force:true}); }
}

async function synthetic(db) {
  const row = { pathname:'/posts/sample/', externalId:'10', body:'Sample', authorName:'Example', owner:'github:user:1',
    createdAt:10, parentExternalId:null, sourceDiscussionNumber:1 };
  const importSource = 'github_discussion';
  const comments = {batch:'comments',payload:{importSource,rows:[{...row,externalId:'11',parentExternalId:'10'},row]}};
  const reactions = {batch:'reactions',payload:{importSource,articleLikes:[{pathname:row.pathname,owner:row.owner,createdAt:12}],
    commentLikes:[{externalId:'11',owner:'github:user:2'}]}};
  for (const input of [comments,reactions]) {
    input.fingerprint = (await maintainSocial(db,'--dry-run',input)).fingerprint;
    check((await maintainSocial(db,'--apply',input)).inserted === 2);
    check((await maintainSocial(db,'--apply',input)).replay);
  }
  for (const input of [reactions,comments]) {
    check((await maintainSocial(db,'--rollback',input)).deleted === 2);
    check((await maintainSocial(db,'--rollback',input)).replay);
  }
  for (const name of ['comments','article_likes','comment_likes','comment_stats','notifications','outbox','social_pending']) {
    check(!await db.prepare('SELECT 1 FROM ' + name + ' LIMIT 1').first());
  }
  return { synthetic:true, batches:2, inserted:4, deleted:4 };
}

async function cli() {
  process.umask(0o077);
  const [mode] = process.argv.slice(2);
  check(process.argv.length === 3);
  if (mode === '--self-test') {
    const temp = await mkdtemp(join(tmpdir(),'social-test-'));
    try { return await local(temp,true,synthetic); }
    finally { await rm(temp,{recursive:true,force:true}); }
  }
  check(!process.stdin.isTTY && ['--dry-run','--apply','--rollback'].includes(mode));
  const bytes = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    check(size <= 1_000_000);
    bytes.push(chunk);
  }
  const raw = new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(bytes));
  const input = JSON.parse(raw);
  const parser = new DatabaseSync(':memory:');
  try {
    check(!parser.prepare('SELECT 1 FROM json_tree(?) GROUP BY parent,key HAVING count(*)>1 LIMIT 1').get(raw));
  } finally { parser.close(); }
  const {directory,...request} = input;
  return local(directory,false,db => maintainSocial(db,mode,request));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(JSON.stringify(await cli())); }
  catch (error) {
    console.error(error instanceof MaintenanceError ? error.message : 'MAINTENANCE_FAILED');
    process.exitCode = 1;
  }
}
