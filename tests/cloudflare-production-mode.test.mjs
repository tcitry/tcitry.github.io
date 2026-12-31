// Production-equivalent Worker configuration tests in isolated local workerd.
// Verifies full business reads/writes, read-only cutover freeze, frozen opt-out
// relay, production protection against dev pilot flags, and production-stage D1 restore.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildBackendConfig, createLocalRegistry } from '../scripts/cloudflare-environment.mjs';
import { restoreApplication } from '../scripts/snapshot/restore.mjs';
import { openEmailToken } from '../worker/lib/email-token.ts';
import { tokens } from './fixtures/cloudflare-session.mjs';
import { installModel, waitTurns } from './fixtures/chat-workerd.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const generated = join(root, '.generated');
const origin = 'https://yindongliang.com';
const pathname = '/docs/Linux/Golang/00-overview/';
const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');

test('production configuration serves full business without pilot flags, honors read-only freeze, and blocks pilot bypasses', async () => {
  await mkdir(generated, { recursive: true });
  const dir = await mkdtemp(join(generated, 'prod-mode-'));
  const prevEnv = {
    WRANGLER_SEND_METRICS: process.env.WRANGLER_SEND_METRICS,
    CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: process.env.CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV,
    WRANGLER_LOG_PATH: process.env.WRANGLER_LOG_PATH,
  };
  Object.assign(process.env, {
    WRANGLER_SEND_METRICS: 'false',
    CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: 'false',
    WRANGLER_LOG_PATH: join(dir, 'wrangler.log'),
  });
  let harness;
  try {
    const registry = createLocalRegistry();
    const { clerkIssuer: issuer, worker: name } = registry.production;
    const auth = tokens(issuer, origin);
    const emailKey = randomBytes(32).toString('hex');
    const config = buildBackendConfig('production', registry);
    config.main = './prod-entry.ts';
    config.d1_databases[0].migrations_dir = join(root, 'migrations');
    const configPath = join(dir, 'prod.json');
    await writeFile(configPath, JSON.stringify(config), { flag: 'wx', mode: 0o600 });
    await writeFile(join(dir, 'prod-entry.ts'), `
      import backend from '../../worker/backend';
      export { RealtimeRoom, ChatSession } from '../../worker/backend';
      (${installModel.toString()})();
      export default backend;
    `, { flag: 'wx', mode: 0o600 });

    const { createTestHarness } = await import('wrangler');
    harness = createTestHarness({ root: dir, workers: [{ configPath }] });
    await harness.listen();
    const worker = () => harness.getWorker(name);
    await worker().applyD1Migrations('DB');
    const { DB } = await worker().getEnv();
    await DB.prepare("INSERT INTO backend_environment VALUES (1, 'production')").run();

    // 1. Default closed state: health 200, business routes 404.
    assert.equal((await worker().fetch(origin + '/api/v1/health')).status, 200);
    assert.equal((await worker().fetch(origin + '/api/v1/me/membership')).status, 404);

    // 2. Verify restoreApplication works against stage='production' with 11 migrations.
    const emptySnapshot = {
      batch: 's1-prod',
      version: 1,
      sourceHash: 'a'.repeat(64),
      entries: [
        {
          key: JSON.stringify(['root', 'emailPreferences', 'pref1']),
          body: JSON.stringify({
            _id: 'pref1', _creationTime: 1700000000000.5, owner: issuer + '|memberA',
            enabled: true, commentReply: true, likes: true, newComment: false, newsletter: true,
            unsubscribeToken: 'prod-fixture-token-001', updatedAt: 1700000000000,
          }),
        },
        {
          key: JSON.stringify(['root', 'migrationBarrier', 'barrier1']),
          body: JSON.stringify({
            _id: 'barrier1', _creationTime: 1700000000000, key: 'write_barrier',
            mode: 'sealed', updatedAt: 1700000000000,
          }),
        },
      ],
    };
    const restored = await restoreApplication(DB, emptySnapshot, {
      objects: [], emailKey, stage: 'production', allowImportedState: false,
    });
    assert.equal(restored.rows, 1);

    for (const sub of ['memberA', 'memberB', 'author']) {
      await DB.prepare("INSERT INTO identity_map VALUES (?, ?, ?, 'import', 0)")
        .bind(issuer, sub, issuer + '|' + sub).run();
    }
    await DB.prepare("INSERT INTO legacy_identities VALUES (?, 'unresolved')")
      .bind(issuer + '|user_conflict').run();

    // Activate production social & email runtime rows (no 'isolated-v1' anywhere).
    await DB.prepare("INSERT INTO social_runtime VALUES (1, 'production')").run();
    await DB.prepare("INSERT INTO email_runtime VALUES (1, 'frozen', 1)").run();

    const prodBase = {
      SITE_ORIGIN: origin,
      CLERK_JWT_KEY: auth.key,
      CLERK_PRO_PLAN_SLUG: 'pro',
      CONSULTATION_ADMIN_TOKEN_IDENTIFIER: issuer + '|author',
      CHAT_TARGET: 'cloudflare',
      EMAIL_TARGET: 'cloudflare',
      INDEXNOW_TARGET: 'cloudflare',
      EMAIL_TOKEN_KEY: emailKey,
      CLOUDFLARE_ACCOUNT_ID: 'f'.repeat(32),
      CLOUDFLARE_API_TOKEN: 'test-token-value-not-a-real-credential',
      AI_SEARCH_PUBLIC_URL: 'https://fixture.search.ai.cloudflare.com/search',
      CLOUDFLARE_EMAIL_ENABLED: 'false',
    };

    const call = async (route, body, opts = {}) => {
      const { status = 200, user = 'memberA', sid = 'desktop', upload = false, method, aud = 'blog-api-production' } = opts;
      const token = user && auth.sign({
        sub: user, sid, aud,
        preferred_username: user, email: user + '@example.invalid', email_verified: true,
      });
      const res = await worker().fetch(origin + '/api/v1/' + route, {
        method: method ?? (body === undefined ? 'GET' : 'POST'),
        body: upload ? gif : body === undefined ? undefined : JSON.stringify(body),
        headers: {
          origin,
          ...(user ? { authorization: 'Bearer ' + token } : {}),
          ...(upload ? { 'content-type': 'image/gif', 'x-request-id': body } : body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
      });
      assert.equal(res.status, status, `${route} expected ${status}, got ${res.status}`);
      if (opts.bytes) return Buffer.from(await res.arrayBuffer());
      const text = await res.text();
      return text ? JSON.parse(text) : null;
    };

    // 3. Injecting any dev pilot flag in production must fail closed.
    await harness.update({ root: dir, workers: [{ configPath, vars: {
      ...prodBase, BACKEND_READS_ENABLED: 'true', BACKEND_WRITES_ENABLED: 'true',
      SIDE_EFFECTS_ENABLED: 'true', BOOKMARK_PILOT: 'isolated-v1',
    } }] });
    assert.equal((await worker().fetch(origin + '/api/v1/health')).status, 503);
    assert.equal((await worker().fetch(origin + '/api/v1/me/membership')).status, 503);
    await call('bookmarks/set', { pathname, title: 'T', bookmarked: true, requestId: randomUUID() }, { status: 404 });
    await call('social/comments.add', { pathname, body: 'x', requestId: randomUUID() }, { status: 404 });

    // 4. Read-only verification + frozen opt-out mode (reads=true, writes=false, side_effects=false).
    await harness.update({ root: dir, workers: [{ configPath, vars: {
      ...prodBase, BACKEND_READS_ENABLED: 'true', BACKEND_WRITES_ENABLED: 'false',
      SIDE_EFFECTS_ENABLED: 'false',
    } }] });
    assert.equal((await worker().fetch(origin + '/api/v1/health')).status, 200);
    assert.equal((await call('me/membership')).isPro, true);
    assert.equal((await call('me/consultation-role', undefined, { user: 'author' })).isAdmin, true);
    assert.equal((await call('bookmarks/get', { pathname })).bookmarked, false);
    assert.deepEqual(await call('social/comments.getSummary', { pathname }, { user: null }), { commentCount: 0, likeCount: 0 });
    assert.deepEqual((await call('assistant/listConversations', { limit: 10 })).page, []);
    // All business writes must be rejected with 404 in read-only mode.
    // Unmapped Clerk users must NOT auto-enrol during read-only mode.
    await call('me/membership', undefined, { user: 'user_fresh1', status: 403 });
    assert.equal(await (await worker().getEnv()).DB.prepare('SELECT count(*) n FROM identity_map WHERE subject=?').bind('user_fresh1').first('n'), 0);
    await call('bookmarks/set', { pathname, title: 'T', bookmarked: true, requestId: randomUUID() }, { status: 404 });
    await call('reader/setReadingMark', { pathname, title: 'T', status: 'read', requestId: randomUUID() }, { status: 404 });
    await call('social/comments.add', { pathname, body: 'Blocked', requestId: randomUUID() }, { status: 404 });
    await call('attachments/comment', randomUUID(), { upload: true, status: 404 });
    await call('assistant/createConversation', { requestId: randomUUID() }, { status: 404 });
    await call('email/updateMine', { enabled: false }, { status: 404 });
    // Frozen inbox one-click opt-out MUST still persist receipt while email_runtime='frozen'.
    await call('email/one-click', { token: 'prod-fixture-token-001', category: 'commentReply' }, { user: null, status: 204 });
    const getDB = async () => (await worker().getEnv()).DB;
    const inboxCount = await (await getDB()).prepare('SELECT count(*) n FROM email_unsubscribe_inbox').first('n');
    assert.equal(inboxCount, 1);

    // Merge the frozen opt-out and open email_runtime -> active, then enable full production writes.
    const db2 = await getDB();
    await db2.prepare("INSERT INTO email_unsubscribe_progress VALUES (1, 'target', 1)").run();
    await db2.prepare("UPDATE email_preferences SET comment_reply=0 WHERE id='pref1'").run();
    await db2.prepare("UPDATE email_runtime SET mode='active' WHERE id=1").run();

    // While BACKEND_WRITES_ENABLED='false' and email_runtime='active', one-click must NOT bypass write gate!
    await call('email/one-click', { token: 'prod-fixture-token-001', category: 'likes' }, { user: null, status: 503 });

    // 5. Full production mode (reads=true, writes=true, side_effects=true, zero pilot flags!).
    await harness.update({ root: dir, workers: [{ configPath, vars: {
      ...prodBase, BACKEND_READS_ENABLED: 'true', BACKEND_WRITES_ENABLED: 'true',
      SIDE_EFFECTS_ENABLED: 'true',
    } }] });
    assert.equal((await worker().fetch(origin + '/api/v1/health')).status, 200);
    // Without CLERK_JWT_AUDIENCE, legacy convex audience must still be rejected.
    await call('me/membership', undefined, { aud: 'convex', status: 401 });
    // With explicit CLERK_JWT_AUDIENCE transition list, both blog-api-production and convex succeed,
    // while multi-audience arrays and wrong-stage audiences remain rejected.
    await harness.update({ root: dir, workers: [{ configPath, vars: {
      ...prodBase, CLERK_JWT_AUDIENCE: 'blog-api-production,convex',
      BACKEND_READS_ENABLED: 'true', BACKEND_WRITES_ENABLED: 'true', SIDE_EFFECTS_ENABLED: 'true',
    } }] });
    assert.equal((await call('me/membership', undefined, { aud: 'convex', status: 200 })).isPro, true);
    assert.equal((await call('me/membership', undefined, { aud: 'blog-api-production', status: 200 })).isPro, true);
    await call('me/membership', undefined, { aud: ['convex', 'blog-api-production'], status: 401 });
    await call('me/membership', undefined, { aud: 'blog-api-dev', status: 401 });
    // Writable production mode enrols legitimate unmapped Clerk user_* accounts while blocking legacy conflicts and non-user subjects.
    assert.equal((await call('me/membership', undefined, { user: 'user_fresh1', status: 200 })).isPro, true);
    const enrolled = await (await getDB()).prepare('SELECT source, owner FROM identity_map WHERE subject=?').bind('user_fresh1').first();
    assert.deepEqual(enrolled, { source: 'enrolment', owner: issuer + '|user_fresh1' });
    await call('me/membership', undefined, { user: 'user_conflict', status: 403 });
    await call('me/membership', undefined, { user: 'unmapped', status: 403 });
    assert.deepEqual(await call('bookmarks/set', { pathname, title: 'Prod', bookmarked: true, requestId: randomUUID() }), { bookmarked: true });
    assert.deepEqual(await call('reader/setReadingMark', { pathname, title: 'Prod', status: 'studied', requestId: randomUUID() }), { status: 'studied' });
    const { imageId } = await call('attachments/consultation', randomUUID(), { upload: true, status: 201 });
    assert.deepEqual(await call('attachments/consultation/' + imageId, undefined, { bytes: true }), gif);
    await call('attachments/consultation/' + imageId, undefined, { user: 'memberB', status: 404 });
    const threadId = await call('social/consultations.start', {
      title: 'Prod Consultation', content: 'Private', requestId: randomUUID(), imageIds: [imageId],
    });
    assert.ok(threadId);
    const commentId = await call('social/comments.add', { pathname, body: 'Prod comment', requestId: randomUUID() });
    assert.ok(commentId);
    const convId = await call('assistant/createConversation', { requestId: randomUUID() });
    await call('assistant/sendMessage', { conversationId: convId, prompt: 'Prod chat', requestId: randomUUID() });
    const turn = await waitTurns((a, b, s = 200) => call('assistant/' + a, b, { status: s }), convId, 'completed');
    assert.equal(turn.answer, '可见回答0完成');
    const mail = await call('email/getMine', {});
    assert.equal(mail.enabled, true);
    assert.equal(mail.commentReply, false);
    const envelope = await (await getDB()).prepare('SELECT unsubscribe_token FROM email_preferences WHERE id=?').bind('pref1').first('unsubscribe_token');
    assert.equal(await openEmailToken({ EMAIL_TOKEN_KEY: emailKey }, issuer + '|memberA', envelope), 'prod-fixture-token-001');
    assert.equal((await worker().scheduled({ cron: '*/5 * * * *' })).outcome, 'ok');
  } finally {
    await harness?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 4 });
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
