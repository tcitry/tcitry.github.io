import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { maintainSocial } from '../scripts/social-maintenance.mjs';
import { migrations } from '../scripts/snapshot/restore.mjs';

const path = '/docs/Golang/00-overview/';
const base = { pathname:'/docs/Linux/Golang/00-overview/', externalId:'10', authorName:'Fixture', body:'Text',
  owner:'github:user:7', createdAt:100, sourceDiscussionNumber:12, parentExternalId:null, githubUserId:7,
  githubLogin:'same-name', sourceUrl:'https://github.com/example/repository/discussions/12#discussioncomment-10' };
const reply = {...base, externalId:'11', parentExternalId:'10', createdAt:99,
  sourceUrl:'https://github.com/example/repository/discussions/12#discussioncomment-11'};
const comments = (rows = [reply,base],batch = 'first') => ({batch,payload:{importSource:'github_discussion',rows}});
const reactions = () => ({batch:'second',payload:{importSource:'giscus',
  articleLikes:[{pathname:path,owner:'github:user:8',title:'Title',createdAt:200}],
  commentLikes:[{externalId:'10',owner:'github:user:8'}]}});

function setup(t,stage = 'dev') {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  sql.exec('PRAGMA foreign_keys=ON');
  for (const name of migrations) sql.exec(readFileSync(new URL('../migrations/' + name, import.meta.url),'utf8'));
  sql.prepare('INSERT INTO backend_environment VALUES(1,?)').run(stage);
  const db = {
    prepare(query) {
      const stmt = sql.prepare(query);
      const bind = (...values) => ({
        first: () => stmt.get(...values),
        run: () => ({meta:stmt.run(...values)}),
      });
      return {...bind(),bind};
    },
    async batch(statements) {
      sql.exec('BEGIN');
      try {
        const result = statements.map(s=>s.run());
        sql.exec('COMMIT');
        return result;
      } catch (error) {
        sql.exec('ROLLBACK');
        throw error;
      }
    },
  };
  const dry = input => maintainSocial(db,'--dry-run',input);
  const approve = async input => ({...input,fingerprint:(await dry(input)).fingerprint});
  const apply = input => maintainSocial(db,'--apply',input);
  const rollback = input => maintainSocial(db,'--rollback',input);
  const count = table => sql.prepare('SELECT count(*) n FROM ' + table).get().n;
  const effects = () => ['comments','article_likes','comment_likes','comment_stats','social_import_batches',
    'notifications','email_send_log','social_pending','outbox','operation_receipts','identity_map'].map(count);
  return {db,sql,dry,approve,apply,rollback,effects};
}

test('topological order, original time and owner survive aliases, exact replay and reverse-order deletion', async t => {
  const {sql,dry,approve,apply,rollback,effects} = setup(t);
  const simulation = await dry(comments());
  assert.equal(simulation.inserted,2);
  assert.doesNotMatch(JSON.stringify(simulation),/Fixture|Text|github|Golang|owner|discussion/);
  assert.deepEqual(effects(),[0,0,0,0,0,0,0,0,0,0,0]);
  const input = await approve(comments());
  assert.equal((await apply(input)).inserted,2);
  assert.equal((await apply(input)).replay,true);
  const rows = sql.prepare('SELECT * FROM comments ORDER BY external_id').all();
  assert.equal(rows[1].parent_id,rows[0].id);
  assert.equal(rows[1].created_at,99);
  assert.equal(rows[1].pathname,path);
  assert.equal(rows[1].owner,base.owner);
  assert.equal(rows[1].github_login,base.githubLogin);
  assert.equal(rows[1].source_url,reply.sourceUrl);
  assert.equal(rows[0].import_source,'github_discussion');
  assert.equal(sql.prepare('SELECT comment_count FROM comment_stats').get().comment_count,2);
  assert.deepEqual(effects(),[2,0,0,1,1,0,0,0,0,0,0]);
  assert.equal((await rollback(input)).deleted,2);
  assert.equal((await rollback(input)).replay,true);
  await assert.rejects(apply(input),/BATCH_RETIRED/);
  assert.deepEqual(effects(),[0,0,0,0,1,0,0,0,0,0,0]);
});

test('overlapping imports skip existing comments and likes, rollback preserves native rows', async t => {
  const {sql,approve,apply,rollback,effects} = setup(t);
  const original = await approve(comments([base]));
  await apply(original);
  const extra = await approve(comments([base,reply],'extra'));
  assert.equal((await apply(extra)).skipped,1);
  await assert.rejects(rollback(original),/HAS_REFERENCES/);
  const likes = await approve(reactions());
  assert.equal((await apply(likes)).inserted,2);
  assert.equal((await apply(likes)).inserted,0);
  const duplicate = await approve({...reactions(),batch:'duplicate'});
  assert.equal((await apply(duplicate)).skipped,2);
  assert.equal((await rollback(duplicate)).deleted,0);
  const id = sql.prepare("SELECT id FROM comments WHERE external_id='10'").get().id;
  sql.prepare("INSERT INTO article_likes(id,creation_time,pathname,owner) VALUES('live',1,?,'member')").run(path);
  sql.prepare("INSERT INTO comment_likes(id,creation_time,comment_id,owner) VALUES('live',1,?,'member')").run(id);
  sql.exec("UPDATE comment_stats SET like_count=2; UPDATE comments SET like_count=2 WHERE external_id='10'");
  assert.equal((await rollback(likes)).deleted,2);
  assert.equal((await rollback(extra)).deleted,1);
  assert.deepEqual(effects(),[1,1,1,1,4,0,0,0,0,0,0]);
  assert.equal(sql.prepare('SELECT like_count FROM comments').get().like_count,1);
  assert.equal(sql.prepare('SELECT like_count FROM comment_stats').get().like_count,1);
  assert.equal(sql.prepare('SELECT comment_count FROM comment_stats').get().comment_count,1);
  assert.equal(sql.prepare('SELECT id FROM comments').get().id,id);
  await assert.rejects(rollback(original),/HAS_REFERENCES/);
});

test('null counters, reaction deduplication and rollback do not claim existing identities', async t => {
  const {sql,approve,apply,rollback} = setup(t);
  sql.exec("INSERT INTO legacy_identities VALUES('github:user:8','github')");
  await apply(await approve(comments([base])));
  sql.exec('UPDATE comments SET like_count=NULL');
  const input = reactions();
  input.payload.commentLikes.push({...input.payload.commentLikes[0]});
  const approved = await approve(input);
  assert.equal((await apply(approved)).skipped,1);
  assert.equal(sql.prepare('SELECT like_count FROM comments').get().like_count,1);
  await rollback(approved);
  assert.equal(sql.prepare('SELECT like_count FROM comments').get().like_count,null);
  assert.equal(sql.prepare("SELECT category FROM legacy_identities WHERE owner='github:user:8'").get().category,'github');
});

test('malformed references, spoofed identity, cross-page parents and non-comment paths stop before writes', async t => {
  const {dry,effects} = setup(t);
  for (const row of [{owner:'issuer|member'},{owner:'github:user:name'},{githubUserId:99},
    {pathname:'/tags/test/'},{pathname:'/docs/%2e%2e/'},{pathname:'/docs/a%2fb/'},{sourceUrl:'javascript:alert(1)'},
    {authorName:' '},{body:'bad\u0000text'},{createdAt:1.5},{externalId:'x'}]) {
    await assert.rejects(dry(comments([{...base,...row}])));
  }
  await assert.rejects(dry(comments([reply])),/PARENT_UNAVAILABLE/);
  await assert.rejects(dry(comments([reply,{...base,parentExternalId:'11'}])),/PARENT_CYCLE/);
  await assert.rejects(dry(comments([base,{...reply,pathname:'/posts/other/'}])),/PARENT_UNAVAILABLE/);
  await assert.rejects(dry(reactions()),/PARENT_UNAVAILABLE/);
  await assert.rejects(dry({...reactions(),payload:{...reactions().payload,unresolved:['missing']}}));
  assert.deepEqual(effects(),[0,0,0,0,0,0,0,0,0,0,0]);
});

test('approval binds the batch and payload, not a broad source-wide delete', async t => {
  const {sql,dry,approve,apply,rollback} = setup(t);
  const request = await approve(comments());
  await assert.rejects(rollback(request),/BATCH_NOT_FOUND/);
  await assert.rejects(apply(comments()),/APPROVAL_REQUIRED/);
  await assert.rejects(apply({...request,batch:'other'}),/APPROVAL_REQUIRED/);
  await assert.rejects(apply({...request,payload:comments([base]).payload}),/APPROVAL_REQUIRED/);
  await apply(request);
  await assert.rejects(dry(comments([base])),/BATCH_CONFLICT/);
  await assert.rejects(rollback({...request,fingerprint:'wrong'}),/APPROVAL_REQUIRED/);
  sql.exec("UPDATE comments SET body='Moderated' WHERE external_id='11'");
  await assert.rejects(rollback(request),/ROW_CHANGED/);
  assert.equal(sql.prepare("SELECT count(*) n FROM comments").get().n,2);
});

test('historical count drift and notification references prevent implicit repair or deletion', async t => {
  const {sql,approve,apply,rollback} = setup(t);
  const request = await approve(comments());
  await apply(request);
  sql.exec('UPDATE comment_stats SET comment_count=1');
  await assert.rejects(rollback(request),/COUNTS_DRIFT/);
  const extra = comments([{...base,externalId:'13'}],'extra');
  await assert.rejects(approve(extra),/COUNTS_DRIFT/);
  sql.exec(`UPDATE comment_stats SET comment_count=2;
    INSERT INTO notifications(id,creation_time,recipient,kind,created_at,comment_id)
    SELECT 'notice',1,'person','new_comment',1,id FROM comments WHERE external_id='10'`);
  await assert.rejects(rollback(request),/HAS_REFERENCES/);
  assert.equal(sql.prepare('SELECT count(*) n FROM notifications').get().n,1);
});

test('production, preview, extra triggers and active social runtime are denied', async t => {
  for (const stage of ['production','preview']) {
    await assert.rejects(setup(t,stage).dry(comments()),/NOT_ISOLATED/);
  }
  const {sql,dry} = setup(t);
  sql.exec("INSERT INTO social_runtime VALUES(1,'isolated-v1')");
  await assert.rejects(dry(comments()),/NOT_ISOLATED/);
  sql.exec('DELETE FROM social_runtime; CREATE TRIGGER changed AFTER INSERT ON comments BEGIN SELECT 1; END');
  await assert.rejects(dry(comments()),/SCHEMA_CHANGED/);
});

test('a changed precondition or a final insert error rolls the entire D1 batch back', async t => {
  for (const race of ["INSERT INTO social_runtime VALUES(1,'isolated-v1')",
    "INSERT INTO article_likes(id,creation_time,pathname,owner) VALUES('late',1,'/posts/other/','live')",null]) {
    const {db,sql,approve,apply,effects} = setup(t);
    const input = await approve(comments());
    const batch = db.batch;
    db.batch = statements => {
      if (race) sql.exec(race);
      else statements.push(db.prepare("INSERT INTO backend_environment VALUES(1,'production')"));
      return batch(statements);
    };
    await assert.rejects(apply(input),/MAINTENANCE_FAILED/);
    assert.deepEqual(effects(),[0,race?.includes('article_likes') ? 1 : 0,0,0,0,0,0,0,0,0,0]);
  }
});

test('CLI rejects remote flags and invalid private input without logging it', () => {
  for (const flag of ['--prod','--remote','--apply']) {
    const result = spawnSync(process.execPath,['--experimental-strip-types','scripts/social-maintenance.mjs',flag],
      {input:JSON.stringify({directory:'invalid-secret-input',batch:'private-data'}),encoding:'utf8'});
    assert.notEqual(result.status,0);
    assert.doesNotMatch(result.stdout + result.stderr,/invalid-secret-input|private-data/);
  }
});
