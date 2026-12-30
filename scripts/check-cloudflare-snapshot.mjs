// A synthetic fixture is the only input. There are no remote bindings,
// production credentials, deploy scripts, or real application handlers here.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { declared } from './cloudflare-source-audit.mjs';
import { stageSnapshot } from './snapshot/stage.mjs';
import { stageObjects } from './snapshot/objects.mjs';
import { storageMap } from './snapshot/storage-map.mjs';
import { restoreApplication } from './snapshot/restore.mjs';
import { verifySocial } from './snapshot/social.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const mode = process.argv[2];
if (process.argv.length !== 3 || !['--synthetic', '--encrypted-rehearsal'].includes(mode)) {
  console.error('Use --synthetic or --encrypted-rehearsal. Remote inputs are disabled.');
  process.exit(2);
}
const python = (args, input) => {
  const child = spawnSync('python3', ['-IB', ...args], {
    cwd: root, env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR },
    encoding: 'utf8', timeout: 90000, maxBuffer: 4 << 20, input,
  });
  if (child.status !== 0) {
    // The helper only accepts synthetic fixtures, never real records.
    console.error(child.stderr?.slice(-1200) || 'Python or age is unavailable');
    process.exit(1);
  }
  return child.stdout;
};
python(['-c', 'import sys,unittest; sys.path[:0]=["scripts/snapshot","tests/snapshot"]; unittest.main(module=None)',
  'discover', '-s', 'tests/snapshot']);
const { before, after, diff } = JSON.parse(python(['tests/snapshot/rehearsal.py', mode], JSON.stringify(declared)));
const { tables, ...counts } = diff;
assert.equal(Object.keys(tables).length, 41);
assert.equal(tables['root.privateNotes'].changed, 1);
assert.equal(tables['root.comments'].hardDeleted, 0);
assert.equal(tables['root.comments'].changed, 1);
assert.equal(tables['root.bookmarks'].hardDeleted, 1);
assert.equal(tables['root.bookmarks'].added, 1);
assert.equal(counts.filesRemoved, 2);

const dir = await mkdtemp(join(tmpdir(), 'snapshot-check-'));
process.env.WRANGLER_SEND_METRICS = 'false';
process.env.WRANGLER_LOG_PATH = join(dir, 'test.log');
process.env.CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV = 'false';

async function check({ DB, FILES }, input, verifyOnly) {
  const { snapshot, objects, summary } = input;
  const { media } = storageMap(snapshot, objects);
  const files = await stageObjects(FILES, snapshot.batch, objects, { verifyOnly, media });
  assert.deepEqual(files, { files: summary.files, bytes: summary.fileBytes });
  const rows = await stageSnapshot(DB, snapshot, { verifyOnly });
  assert.equal(rows.entries, snapshot.entries.length);
  return { ...rows, files: files.files, fileBytes: files.bytes };
}

let server;
try {
  const { localRecovery } = await import('./snapshot/local.mjs');
  const { build } = await import('esbuild');
  const bundle = await build({ absWorkingDir: root, entryPoints: ['worker/lib/attachment-access.ts'],
    platform: 'node', format: 'esm', bundle: true, write: false });
  const { listAttachmentImages, readAttachment } = await import(
    'data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'));
  const emailKey = randomBytes(32).toString('hex');
  const payload = value => ({ ...value, issuer: 'https://issuer.invalid',emailKey });
  for (const input of [before, after]) {
    const isolated = await mkdtemp(join(dir, 'independent-'));
    const restored = await localRecovery(isolated, payload(input), false);
    assert.equal(restored.active, 2);
    assert.equal(restored.social.notifications, 4);
    assert.equal(restored.social.recipientRoleChecks, 6);
    assert.equal(restored.limits, 1);
    assert.equal(restored.files.files, input.summary.files);
    assert.equal(restored.files.bytes, input.summary.fileBytes);
    assert.equal(restored.application.rows, 28);
    assert.deepEqual(restored.email,{preferences:1,disabled:1,logs:2,throttles:1});
    assert.deepEqual(restored.storage, { groups: { root: 7, agent: 2, rateLimiter: 1 },
      boundImages: 4, unboundImages: 1, agentFiles: 2, orphans: 4, shared: 1, repeatedReferences: 1 });
    assert.equal(restored.underline, 1);
    for (const table of ['bookmarks', 'readingMarks', 'readingProgress', 'textAnnotations', 'privateNotes']) {
      assert.ok(restored.tables['root.' + table].restored > 0);
    }
    assert.deepEqual(restored.effects, { outbox: 0, charges: 0, receipts: 0 });
    assert.equal(restored.quarantined, 0);
    for (const [name, expected] of Object.entries(input.summary.tables)) {
      assert.deepEqual(restored.tables[name], { source: expected.count, restored: expected.count,
        missing: 0, extra: 0, changed: 0 });
    }
    assert.deepEqual(await localRecovery(isolated, payload(input), false), restored);
    assert.deepEqual(await localRecovery(isolated, payload(input), true), restored);
    await assert.rejects(localRecovery(isolated, { ...payload(input), issuer: 'https://other.invalid' }, true),
      /UNRESOLVED_IDENTITY/);
    await assert.rejects(localRecovery(isolated, payload(input === before ? after : before), true));
  }
  const { createTestHarness } = await import('wrangler');
  await writeFile(join(dir, 'isolated.mjs'), 'export default {fetch(){return new Response(null,{status:404})}}');
  const workers = [];
  for (const [i, name] of ['precopy', 'recovery'].entries()) {
    const configPath = join(dir, name + '.json');
    await writeFile(configPath, JSON.stringify({
      name, main: 'isolated.mjs', compatibility_date: '2026-09-07', workers_dev: false,
      preview_urls: false, send_metrics: false, account_id: 'local-dry-run-only',
      d1_databases: [
        { binding: 'DB', database_name: name, database_id: '00000000-0000-4000-8000-00000000000' + (i+1), remote: false },
        { binding: 'APP', database_name: name + '-app', database_id: '00000000-0000-4000-8000-00000000000' + (i+3),
          migrations_dir: join(root, 'migrations'), remote: false },
      ],
      r2_buckets: [{ binding: 'FILES', bucket_name: name + '-files', remote: false }],
    }), { flag: 'wx', mode: 0o600 });
    workers.push({ configPath });
  }
  server = createTestHarness({ root: dir, workers });
  await server.listen();
  const primary = await server.getWorker('precopy').getEnv();
  const backup = await server.getWorker('recovery').getEnv();
  await check(primary, before, false);
  await check(primary, before, false);
  const result = await check(primary, after, false);
  await check(primary, before, true);
  await check(primary, after, true);
  await assert.rejects(check(backup, after, true), /MISSING_OBJECT/);
  assert.deepEqual(await check(backup, after, false), result);
  await check(backup, after, true);
  await assert.rejects(stageSnapshot(backup.DB, before.snapshot, { verifyOnly: true }), /MISSING/);
  let application;
  for (const [name, { APP, FILES }, {snapshot, objects}] of [['precopy', primary, before], ['recovery', backup, after]]) {
    await server.getWorker(name).applyD1Migrations('APP');
    await APP.prepare("INSERT INTO backend_environment VALUES(1,'dev')").run();
    await assert.rejects(restoreApplication(APP,snapshot,{objects}),/EMAIL_KEY/);
    application = await restoreApplication(APP, snapshot, { objects,emailKey });
    assert.deepEqual(application, { rows: 28, tables: 19 });
    const token = await APP.prepare('SELECT unsubscribe_token FROM email_preferences').first('unsubscribe_token');
    assert.ok(token.startsWith('v1.') && !token.includes('legacy-synthetic'));
    await assert.rejects(restoreApplication(APP,snapshot,{objects,verifyOnly:true,emailKey:randomBytes(32).toString('hex')}),/RESTORE_FAILED/);
    const social = await verifySocial(APP, snapshot);
    assert.equal(social.threads,1);
    assert.equal(social.messages,2);
    assert.equal(social.notifications,4);
    assert.equal(social.missingStats,0);
    assert.equal(social.missingLikeCounters,0);
    assert.equal(social.imported,1);
    assert.equal(social.deleted,name==='recovery'?1:0);
    assert.equal(social.replyEdges,1);
    assert.equal(await APP.prepare('SELECT count(*) AS n FROM social_pending').first('n'),0);
    assert.deepEqual(await restoreApplication(APP, snapshot, { objects, emailKey,verifyOnly: true }), application);
    await assert.rejects(restoreApplication(APP, snapshot, { objects,emailKey }), /NOT_ISOLATED/);
    assert.equal(await APP.prepare("SELECT image_ids FROM comments WHERE id='child'").first('image_ids'),
      '["second","photo"]');
    assert.equal(await APP.prepare("SELECT image_ids FROM consultation_messages WHERE id='message'").first('image_ids'),
      '["msg-z","msg-a"]');
    assert.equal(await APP.prepare("SELECT count(DISTINCT object_key) AS n FROM attachment_sources WHERE storage_id='file'").first('n'), 3);
    assert.equal(await APP.prepare("SELECT count(*) AS n FROM attachment_uploads").first('n'), 0);
    assert.equal(await APP.prepare("SELECT created_at FROM comment_images WHERE id='unbound'").first('created_at'), 13);
    // Use the Worker access layer against the actual recovered D1 and R2.
    const user = { owner: 'https://issuer.invalid|user_a', expiresAt: Number.MAX_SAFE_INTEGER };
    const other = { ...user, owner: 'https://issuer.invalid|user_b' };
    const comments = await listAttachmentImages(APP, other, { purpose: 'comment', commentId: 'child' });
    const target = { purpose: 'consultation', threadId: 'thread', messageId: 'message' };
    const messages = await listAttachmentImages(APP, user, target);
    assert.deepEqual(comments.map(i => i.id), ['second', 'photo']);
    assert.deepEqual(messages.map(i => i.id), ['msg-z', 'msg-a']);
    assert.deepEqual(await listAttachmentImages(APP, other, target), []);
    for (const { id, url, size } of [...comments, ...messages]) {
      const purpose = messages.some(item => item.id === id) ? 'consultation' : 'comment';
      assert.equal(url, '/api/v1/attachments/' + purpose + '/' + id);
      const res = await readAttachment(APP, FILES, user, purpose, id);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'image/gif');
      assert.match(res.headers.get('cache-control'), /private, no-store/);
      assert.equal((await res.arrayBuffer()).byteLength, size);
    }
    assert.equal((await readAttachment(APP, FILES, other, 'consultation', 'msg-a')).status, 404);
    assert.equal((await readAttachment(APP, FILES, user, 'comment', 'unbound')).status, 404);
    assert.equal((await APP.prepare('SELECT count(*) AS n FROM outbox').first()).n, 0);
    // Only damage this disposable synthetic projection, after byte verification.
    // Neither the raw snapshot nor an actual recovery is writable here.
    const inconsistent = structuredClone(snapshot);
    const entry = inconsistent.entries.find(e => e.key===JSON.stringify(['root','comments','child']));
    const child = JSON.parse(entry.body);
    delete child.likeCount;
    entry.body = JSON.stringify(child);
    await assert.rejects(verifySocial(APP, inconsistent), /SOCIAL_AUDIT_MISSING_LIKE_COUNTER/);
    await APP.prepare("UPDATE notifications SET read_at=20 WHERE id='answer-note'").run();
    await assert.rejects(verifySocial(APP, snapshot), /SOCIAL_AUDIT_NOTIFICATION/);
    await APP.prepare("UPDATE notifications SET read_at=NULL WHERE id='answer-note'").run();
    await APP.prepare("UPDATE consultation_threads SET updated_at=22 WHERE id='thread'").run();
    await assert.rejects(verifySocial(APP, snapshot), /SOCIAL_AUDIT_THREAD/);
    await APP.prepare("UPDATE comment_stats SET comment_count=comment_count+1 WHERE id='totals'").run();
    await assert.rejects(verifySocial(APP, snapshot), /SOCIAL_AUDIT_ARTICLE_TOTALS/);
  }
  const key = 'snapshot/' + after.snapshot.batch + '/' + after.objects[0].key;
  await backup.FILES.put(key, 'corrupted');
  await assert.rejects(check(backup, after, false), /OBJECT_MISMATCH/);
  await assert.rejects(check(backup, after, true), /OBJECT_MISMATCH/);
  console.log(JSON.stringify({ mode, tables: Object.keys(tables).length, ...result, ...counts, application, restored: true }));
} finally {
  await server?.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 4 });
}
