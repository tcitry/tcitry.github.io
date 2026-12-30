// Explicit integration check. Never point this at the site's shared Clerk application.
import { spawnSync } from 'node:child_process';
import { createPublicKey, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { buildClerkFixture, verifyReaderUi } from '../tests/fixtures/cloudflare-reader-browser.mjs';
import { buildBackendConfig, createLocalRegistry } from './cloudflare-environment.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const origin = 'https://localhost:43126';
const testEmails = ['migration-a+clerk_test@example.com', 'migration-b+clerk_test@example.com'];
const check = (condition, code) => { if (!condition) throw Error(code); };
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(HOME|PATH|LANG|TMPDIR|USER|HTTPS?_PROXY|NO_PROXY|NODE_EXTRA_CA_CERTS|NODE_USE_ENV_PROXY|SSL_CERT_FILE)$/i.test(key)));
let step = 'configuration';

function clerk(...args) {
  const proc = spawnSync('clerk', args, {
    env: { ...cleanEnv, CI:'1', NO_COLOR:'1' }, cwd:root, timeout:30_000, encoding:'utf8',
  });
  check(proc.status === 0, 'CLERK_UNAVAILABLE');
  return JSON.parse(proc.stdout);
}

async function setup() {
  check(process.argv[2] === '--isolated' && (process.argv.length === 3 ||
    (process.argv.length === 4 && process.argv[3] === '--set-test-username')), 'EXPLICIT_OPT_IN_REQUIRED');
  const { id } = JSON.parse(await readFile(join(root, '.artifacts/isolated-dev/clerk-instance.json'), 'utf8'));
  const response = clerk('apps','list','--json');
  const apps = Array.isArray(response) ? response : response.data;
  const app = apps.find(a => a.application_id === id && a.name === 'tcitry-blog-migration-dev');
  check(app?.instances.length === 1 && app.instances[0].environment_type === 'development', 'NOT_ISOLATED');
  const pk = app.instances[0].publishable_key;
  check(pk.startsWith('pk_test_'), 'PRODUCTION_NOT_ALLOWED');
  const issuer = 'https://' + Buffer.from(pk.slice(8), 'base64').toString().replace(/\$$/, '');
  check(/^https:\/\/[a-z0-9.-]+\.accounts\.dev$/.test(issuer), 'INVALID_ISSUER');
  const args = ['--app', id, '--instance','dev'];
  const api = (path, ...options) => clerk('api', path, ...args, ...options);
  const settings = api('/environment', '--fapi');
  check(settings.auth_config?.test_mode === true, 'TEST_MODE_REQUIRED');
  const users = api('/users');
  check(users.length === 2, 'EXPECTED_TWO_FIXTURES');
  const ids = testEmails.map(email => {
    const user = users.find(u => u.email_addresses.length === 1 &&
      u.email_addresses[0].email_address === email && u.email_addresses[0].verification?.status === 'verified');
    check(user?.id?.startsWith('user_'), 'UNKNOWN_TEST_ACCOUNT');
    return user.id;
  });
  const expectedPro = ids.map(userId => {
    const response = api('/users/' + userId + '/billing/subscription');
    check(Array.isArray(response.subscription_items) && response.status === 'active', 'BILLING_UNAVAILABLE');
    return response.subscription_items.some(item => item.status === 'active' && item.plan?.slug === 'pro');
  });
  const jwks = api('/jwks').keys;
  check(jwks.length === 1 && jwks[0].kty === 'RSA', 'CHECK_KEY_ROTATION');
  const key = createPublicKey({ key:jwks[0], format:'jwk' }).export({ type:'spki', format:'pem' });
  const {token} = api('/testing_tokens', '-X','POST','--yes');
  check(typeof token === 'string' && token.length > 0, 'TEST_TOKEN_UNAVAILABLE');
  return { pk, issuer, ids, key, token, expectedPro };
}

async function main() {
  const { pk, issuer, ids, key, token, expectedPro } = await setup();
  step = 'worker';
  const tmp = await mkdtemp(join(root,'.artifacts/isolated-dev/browser-'));
  process.env.WRANGLER_LOG_PATH = join(tmp,'wrangler.log');
  process.env.WRANGLER_SEND_METRICS = 'false';
  process.env.CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV = 'false';
  const { createTestHarness } = await import('wrangler');
  const config = buildBackendConfig('dev', createLocalRegistry());
  config.main = join(root,'worker/backend.ts');
  config.d1_databases[0].migrations_dir = join(root,'migrations');
  Object.assign(config.vars, { CLERK_FRONTEND_API_URL:issuer, SITE_ORIGIN:origin, CLERK_JWT_KEY:key,
    CLERK_PRO_PLAN_SLUG:'pro', CONSULTATION_ADMIN_TOKEN_IDENTIFIER:issuer + '|' + ids[1], BACKEND_READS_ENABLED:'true',
    BACKEND_WRITES_ENABLED:'true', BOOKMARK_PILOT:'isolated-v1', ATTACHMENT_PILOT:'isolated-v1',
    SOCIAL_PILOT:'isolated-v1', EMAIL_TARGET:'isolated-v1', CHAT_TARGET:'isolated-v1', EMAIL_TOKEN_KEY:randomBytes(32).toString('hex') });
  const configPath = join(tmp,'test.json');
  await writeFile(configPath, JSON.stringify(config), { mode:0o600 });
  const server = createTestHarness({ root:tmp, workers:[{ configPath }] });
  let browser;
  try {
    await server.listen();
    const worker = server.getWorker();
    const { DB } = await worker.getEnv();
    await worker.applyD1Migrations('DB');
    await DB.prepare("INSERT INTO backend_environment VALUES(1,'dev')").run();
    // A historical conversation has no new-operation receipt or side effects.
    const owner = issuer + '|' + ids[0];
    await DB.batch([
      DB.prepare("INSERT INTO consultation_threads VALUES('history',1,?,'Fixture','waiting',1,1,'initial-request-id')").bind(owner),
      DB.prepare("INSERT INTO consultation_messages VALUES('initial',1,'history','member','Fixture',1,'initial-request-id',?,NULL)").bind(owner),
      DB.prepare("INSERT INTO social_runtime VALUES(1,'isolated-v1')"),
      DB.prepare("INSERT INTO email_runtime VALUES(1,'active',1)"),
    ]);
    for (const subject of ids) {
      await DB.prepare("INSERT INTO identity_map VALUES(?,?,?,'import',0)")
        .bind(issuer,subject,issuer + '|' + subject).run();
    }
    step = 'bundle';
    const bundle = await buildClerkFixture(root, pk);
    step = 'browser';
    browser = await chromium.launch({headless:true});
    const page = await browser.newPage({ serviceWorkers:'block' });
    // Serve the local fixture at a virtual HTTPS loopback origin. The only
    // remote requests allowed are the development instance and its SDK assets.
    let active = -1;
    const verified = new Set();
    await page.route('**/*', async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.origin === issuer) {
        if (url.pathname.startsWith('/v1/')) url.searchParams.set('__clerk_testing_token', token);
        return route.continue({url:url.href});
      }
      if (url.origin !== origin) return route.abort();
      if (url.pathname === '/') {
        return route.fulfill({contentType:'text/html', body:'<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/test.css"><div id="app"></div><script type="module" src="/test.js"></script>'});
      }
      if (url.pathname === '/test.js') return route.fulfill({contentType:'text/javascript',body:bundle.js});
      if (url.pathname === '/test.css') return route.fulfill({contentType:'text/css',body:bundle.css});
      const bookmarks = /^\/api\/v1\/bookmarks\/(get|set|list)$/.test(url.pathname);
      const reader = /^\/api\/v1\/reader\/(getReadingMark|setReadingMark|clearReadingMark|listReadingMarks|listPageTextAnnotations|listTextAnnotations|createTextAnnotation|deleteTextAnnotation)$/.test(url.pathname);
      const account = url.pathname.startsWith('/api/v1/me/');
      const attachment = /^\/api\/v1\/attachments\/(comment|consultation)(\/[a-zA-Z0-9_-]+)?$/.test(url.pathname);
      // route.fulfill buffers the response. Only the workerd pilot checks live
      // invalidations. Let this browser process a single handshake and EOF.
      if (/^\/api\/v1\/(reader|bookmarks)\/events$/.test(url.pathname)) {
        return route.fulfill({contentType:'text/event-stream',body:'data: {"version":0}\n\n'});
      }
      const social = /^\/api\/v1\/social\/[A-Za-z]+\.[A-Za-z]+$/.test(url.pathname);
      const mail = /^\/api\/v1\/email\/(getMine|updateMine)$/.test(url.pathname);
      const chat = /^\/api\/v1\/assistant\/(createConversation|getConversation|listConversations|listThreadMessages)$/.test(url.pathname);
      if (!account && !reader && !bookmarks && !attachment && !social && !mail && !chat) return route.fulfill({status:404,body:''});
      let relay = 'headers';
      try {
        const source = await req.allHeaders();
        // Forward only the request fields the isolated backend consumes.
        // HTTP/2 pseudo-headers and browser credentials must not be replayed.
        const headers = Object.fromEntries(['authorization', 'origin', 'sec-fetch-site', 'content-type', 'accept', 'x-request-id']
          .filter(name => Object.hasOwn(source, name)).map(name => [name, source[name]]));
        relay = 'worker';
        const res = await worker.fetch(url.href, { method:req.method(), headers, body:req.postDataBuffer() ?? undefined });
        // Drain the first response before dispatching the two negative probes.
        // No workerd response stream should outlive its request here.
        relay = 'read';
        const body = Buffer.from(await res.arrayBuffer());
        if (account && res.status === 200 && active >= 0 && !verified.has(active)) {
          relay = 'forbidden';
          const forbidden = await worker.fetch(url.href, {
            method:'GET', headers:{...headers, origin:'https://other.invalid'},
          });
          await forbidden.text();
          relay = 'anonymous';
          const anonymous = await worker.fetch(url.href);
          await anonymous.text();
          if (forbidden.status !== 403 || anonymous.status !== 401) {
            console.error('Isolated development check access mismatch', forbidden.status, anonymous.status);
            return route.abort();
          }
          verified.add(active);
        }
        if (account && res.status >= 400) console.error('Isolated development check account response', res.status);
        relay = 'fulfill';
        return await route.fulfill({status:res.status,contentType:res.headers.get('content-type') ?? undefined,body});
      } catch (error) {
        if (account) console.error('Isolated development check account relay failed', relay,
          error instanceof TypeError ? 'TYPE' : 'OTHER');
        return route.abort();
      }
    });
    const start = origin + '/?fixture=account#reply';
    await page.goto(start);
    await page.waitForFunction(() => window.Clerk?.loaded, null, {timeout:25000});
    let previousImage;
    for (const [i,email] of testEmails.entries()) {
      active = i;
      step = 'login-' + (i + 1);
      const ok = await page.evaluate(async email => {
        const c = window.Clerk;
        const attempt = await c.client.signIn.create({identifier:email});
        const method = attempt.supportedFirstFactors.find(f => f.strategy === 'email_code');
        if (!method) return false;
        await attempt.prepareFirstFactor({ strategy:'email_code', emailAddressId:method.emailAddressId });
        const result = await attempt.attemptFirstFactor({ strategy:'email_code', code:'424242' });
        if (result.status !== 'complete') return false;
        await c.setActive({session:result.createdSessionId});
        return true;
      },email);
      check(ok, 'TEST_LOGIN_FAILED');
      await page.waitForFunction(() => window.Clerk.session?.status === 'active');
      step = 'verification-' + (i + 1);
      const renewal = await page.evaluate(async () => {
        window.fixture = window.makeSession();
        const session = window.Clerk.session;
        const old = await session.getToken();
        await new Promise(resolve => setTimeout(resolve,1200));
        const fresh = await session.getToken({skipCache:true});
        const claims = session.lastActiveToken?.jwt?.claims;
        const valid = claims?.sid === session.id && claims?.sub === session.user.id;
        return {valid, refreshed:!!fresh && old !== fresh};
      });
      step = 'role-' + (i + 1);
      const role = await page.evaluate(() => window.fixture.read('consultation-role'));
      step = 'membership-' + (i + 1);
      const membership = await page.evaluate(() => window.fixture.read('membership'));
      const result = { ...renewal, role, membership };
      check(result.valid && result.refreshed && result.role.isAdmin === (i === 1) &&
        verified.has(i) && result.membership.configured && result.membership.isPro === expectedPro[i] &&
        result.membership.isAdmin === (i === 1), 'SESSION_MISMATCH');
      check(page.url() === start, 'RETURN_URL_CHANGED');
      if (i === 0 && process.argv[3] === '--set-test-username') {
        // Opt-in only, after proving instance, issuer, test mode and both
        // synthetic email identities. Never replace an existing username.
        step = 'test-username';
        const ok = await page.evaluate(async expected => {
          const clerk = window.Clerk;
          if (clerk.session?.user?.id !== expected || clerk.user?.id !== expected) return false;
          if (!clerk.user.username) await clerk.user.update({username:'migration_reader'});
          await clerk.session.reload();
          await clerk.session.getToken({skipCache:true});
          const claims = clerk.session.lastActiveToken?.jwt?.claims;
          return !!clerk.user.username && claims?.preferred_username === clerk.user.username &&
            claims?.picture?.startsWith('https://') && claims?.aud === 'blog-api-dev';
        },ids[i]);
        check(ok,'MISSING_TEST_PROFILE');
      }
      step = 'chat-' + (i + 1);
      check(await page.evaluate(async ()=>{
        const rpc=(action,input)=>window.fixture.assistant(action,input,AbortSignal.timeout(15000));
        const before=await rpc('listConversations',{limit:10});
        const conversationId=await rpc('createConversation',{requestId:crypto.randomUUID()});
        const opened=await rpc('getConversation',{conversationId});
        const turns=await rpc('listThreadMessages',{conversationId,limit:10});
        const list=await rpc('listConversations',{limit:10});
        return before.page.length===0 && opened.id===conversationId && opened.activeRun===null &&
          turns.page.length===0 && list.page.length===1 && list.page[0].id===conversationId;
      }),'CHAT_ISOLATION');
      console.log('Independent Clerk account opened only its own Agent',i+1);
      step = 'mail-' + (i + 1);
      const preferenceCheck = await page.evaluate(async admin=>{
        const send = (action,input) => window.fixture.email(action,input,AbortSignal.timeout(10000));
        const before = await send('getMine',{});
        const after = await send('updateMine',{enabled:true,commentReply:true,newComment:true});
        const saved = await send('getMine',{});
        return !before.enabled && !before.commentReply && !before.commentReplyDeliveryEnabled &&
          after.isAdmin===admin && after.newComment===admin && saved.enabled && saved.commentReply &&
          !saved.commentReplyDeliveryEnabled && !('unsubscribeToken' in saved);
      },i===1);
      check(preferenceCheck,'EMAIL_PREFERENCE_MISMATCH');
      console.log('Real test account passed isolated email preference and delivery-off checks',i+1);
      step = 'social-' + (i + 1);
      const social = await page.evaluate(async ({admin, pro}) => {
        const client = window.fixture;
        const call = (action,input) => client.social(action,input,AbortSignal.timeout(10000));
        const page = {paginationOpts:{cursor:null,numItems:10}};
        const pathname = '/docs/Linux/Golang/00-overview/';
        const like = {pathname,liked:true,requestId:crypto.randomUUID()};
        if (await call('comments.getMyLike',{pathname})) throw Error('LIKE_LEAK');
        await call('comments.setLike',like);
        await call('comments.setLike',like);
        const counts = await call('comments.getSummary',{pathname:'/docs/Golang/00-overview/'});
        if (counts.likeCount !== (admin?2:1)) throw Error('LIKE_COUNT');
        const signed = window.Clerk.session.lastActiveToken?.jwt?.claims;
        const named = !!(signed?.preferred_username || signed?.nickname);
        const add = {pathname,body:'Test',requestId:crypto.randomUUID()};
        if (named) {
          const id = await call('comments.add',add);
          if (await call('comments.add',add)!==id) throw Error('REPLAY_FAILED');
          const posted = (await call('comments.list',{pathname,...page})).page.find(row=>row.id===id);
          if (posted?.authorName!==(signed.preferred_username || signed.nickname) ||
              (signed.picture && posted.authorImageUrl!==signed.picture)) throw Error('PROFILE_MISMATCH');
          await call('comments.remove',{id});
        } else if (await call('comments.add',add).then(()=>false,e=>e.message==='USERNAME_UNAVAILABLE')!==true) {
          throw Error('REQUIRE_PROFILE');
        }
        const thread = {threadId:'history'};
        const list = await call(admin?'consultations.listInbox':'consultations.listThreads',page);
        if (!list.page.some(row=>row._id==='history')) throw Error('HISTORY_MISSING');
        const messages = await call('consultations.listMessages',{...thread,...page});
        if (!messages.page.some(row=>row._id==='initial')) throw Error('MESSAGE_MISSING');
        const send = {...thread,requestId:crypto.randomUUID(),content:'Fixture'};
        if (admin) {
          const id = await call('consultations.reply',send);
          if (await call('consultations.reply',send)!==id) throw Error('REPLY_REPLAY');
          await call('consultations.close',thread);
        } else {
          if (await call('consultations.listInbox',page).then(()=>false,e=>e.message==='FORBIDDEN')!==true) {
            throw Error('INBOX_NOT_PRIVATE');
          }
          const replay = {title:'Fixture',content:'Fixture',requestId:'initial-request-id'};
          if (await call('consultations.start',replay)!=='history') throw Error('HISTORY_REPLAY');
          if (pro) await call('consultations.send',send);
          else if (await call('consultations.send',send).then(()=>false,e=>e.message==='PRO_REQUIRED')!==true) {
            throw Error('UPGRADE_REQUIRED');
          }
        }
        return {named,closed:(await call('consultations.getThread',thread)).status==='closed'};
      }, {admin:i===1, pro:membership.isPro});
      check(social.closed === (i===1),'SOCIAL_CHECK');
      console.log('Real test social access passed',social.named?'signed profile':'missing profile refused',membership.isPro?'Pro':'free');
      step = 'attachments-' + (i + 1);
      previousImage = await page.evaluate(async previous => {
        const client = window.makeAttachments(window.fixture);
        const bytes = Uint8Array.from(atob('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='), c => c.charCodeAt(0));
        const file = new File([bytes], 'fixture.gif', {type:'image/gif'});
        if (previous) {
          const denied = await client.download('consultation', previous).then(() => false, () => true);
          if (!denied) throw Error('CROSS_SESSION_IMAGE');
        }
        const key = crypto.randomUUID();
        const id = await client.upload('consultation', file, key);
        if (await client.upload('consultation', file, key) !== id) throw Error('DUPLICATE_UPLOAD');
        const blob = await client.download('consultation', id);
        const data = new Uint8Array(await blob.arrayBuffer());
        if (blob.type !== file.type || data.length !== bytes.length || !data.every((b,j) => b === bytes[j])) {
          throw Error('IMAGE_CHANGED');
        }
        const draft = await client.upload('comment', file, crypto.randomUUID());
        await client.discard('comment', draft);
        if (await client.download('comment', draft).then(() => true, () => false)) throw Error('DISCARD_FAILED');
        return id;
      }, previousImage);
      step = 'bookmarks-' + (i + 1);
      const isolated = await page.evaluate(async () => {
        const api = window.makeBookmarks(window.fixture);
        const pathname = '/docs/Linux/Golang/00-overview/';
        const legacy = '/docs/Golang/00-overview/';
        const initial = await api.get({ pathname });
        const list = await api.list({ limit: 5 });
        if (initial.bookmarked || list.items.length) return false;
        const input = { pathname, title: 'Synthetic', requestId: crypto.randomUUID(), bookmarked: true };
        const changed = await api.set(input);
        const replay = await api.set(input);
        const verified = await api.get({ pathname: legacy });
        const page = await api.list({ limit: 5 });
        return changed.bookmarked && replay.bookmarked && verified.bookmarked &&
          page.items.length === 1 && page.items[0].pathname === legacy;
      });
      check(isolated, 'BOOKMARK_ISOLATION_FAILED');
      await verifyReaderUi(page, i, phase => { step = 'reader-' + phase + '-' + (i + 1); });
      step = 'profile-' + (i + 1);
      await page.evaluate(() => window.Clerk.openUserProfile({ __experimental_startPath:'/billing' }));
      await page.locator('.cl-userProfile-root').waitFor({ state:'visible', timeout:15000 });
      await page.getByText(/subscription|current plan|free user|manage billing/i).first()
        .waitFor({ state:'visible', timeout:15000 });
      await page.evaluate(() => window.Clerk.closeUserProfile());
      console.log('Real test login, role, Billing UI, plan, access control and renewal passed for account', i + 1);
      step = 'logout-' + (i + 1);
      await page.evaluate(async () => {
        window.fixture.onClose(() => sessionStorage.setItem('closed','yes'));
        await window.Clerk.signOut({redirectUrl:window.location.href});
      });
      await page.waitForFunction(() => window.Clerk?.loaded && !window.Clerk.session);
      check(await page.evaluate(() => sessionStorage.getItem('closed') === 'yes'), 'STALE_SESSION');
      check(page.url() === start, 'LOGOUT_URL_CHANGED');
      await page.evaluate(() => sessionStorage.clear());
    }
    check(await DB.prepare('SELECT count(*) AS n FROM bookmarks').first('n') === 2, 'INCORRECT_BOOKMARK_COUNT');
    check(await DB.prepare("SELECT count(*) AS n FROM email_preferences WHERE enabled=1 AND comment_reply=1 AND substr(unsubscribe_token,1,3)='v1.'").first('n')===2 &&
      await DB.prepare("SELECT count(*) AS n FROM email_send_log").first('n')===0,'EMAIL_ISOLATION');
    check(await DB.prepare("SELECT count(DISTINCT owner) AS n FROM comment_images WHERE purpose='consultation'").first('n') === 2 &&
      await DB.prepare("SELECT count(*) AS n FROM attachment_uploads WHERE state='retired'").first('n') === 2,
      'INCORRECT_UPLOAD_COUNT');
    check(await DB.prepare("SELECT count(*) AS n FROM notifications WHERE recipient=? AND kind='consultation_reply'")
      .bind(owner).first('n')===1,'REPLY_NOTIFICATION');
    console.log('Real test accounts passed authenticated image uploads, byte checks, replay, discard and session isolation.');
    check(await DB.prepare('SELECT count(DISTINCT owner) AS n FROM reading_marks').first('n') === 2,
      'INCORRECT_READING_MARK_COUNT');
    check(await DB.prepare("SELECT count(DISTINCT owner) AS n FROM text_annotations WHERE type='note'").first('n') === 2 &&
      await DB.prepare("SELECT count(*) AS n FROM text_annotations").first('n') === 2, 'INCORRECT_ANNOTATION_COUNT');
    console.log('Real test accounts passed browser bookmark replay, alias, reading marks, notes, highlights, filters and account isolation.');
    check(!JSON.stringify(server.getLogs()).includes('Bearer '), 'PRIVATE_LOG');
  } finally {
    await browser?.close();
    await server.close();
    await rm(tmp, { recursive:true, force:true, maxRetries:3 });
  }
}

main().catch(error => {
  const reason = /^[A-Z_]{3,60}$/.test(error?.message) ? error.message :
    error?.message?.match(/UNAUTHENTICATED|UNAVAILABLE|FORBIDDEN|AbortError|Timeout|Execution context was destroyed/)?.[0] ?? 'CHECK_FAILED';
  console.error('Isolated development check failed', step, reason);
  process.exitCode = 1;
});
