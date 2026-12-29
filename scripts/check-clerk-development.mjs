// Explicit integration check. Never point this at the site's shared Clerk application.
import { spawnSync } from 'node:child_process';
import { createPublicKey } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { build } from 'esbuild';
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
  check(process.argv.length === 3 && process.argv[2] === '--isolated', 'EXPLICIT_OPT_IN_REQUIRED');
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
    BACKEND_WRITES_ENABLED:'true', BOOKMARK_PILOT:'isolated-v1' });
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
    for (const subject of ids) {
      await DB.prepare("INSERT INTO identity_map VALUES(?,?,?,'import',0)")
        .bind(issuer,subject,issuer + '|' + subject).run();
    }
    const bundle = await build({
      stdin: { loader:'tsx', resolveDir:root, contents:`
        import {createRoot} from 'react-dom/client';
        import Provider from './src/components/auth/BlogClerkProvider';
        import {createClerkWorkerSession} from './src/components/auth/worker-session';
        import {createWorkerBookmarks} from './src/components/reader/worker-bookmarks';
        window.makeSession = () => createClerkWorkerSession(window.Clerk);
        window.makeBookmarks = createWorkerBookmarks;
        createRoot(document.getElementById('app')).render(<Provider><span>ready</span></Provider>);
      ` },
      write:false, jsx:'automatic', bundle:true, platform:'browser', format:'esm',
      define:{'import.meta.env.PUBLIC_CLERK_PUBLISHABLE_KEY':JSON.stringify(pk),
        'import.meta.env.DEV':'false', 'process.env.NODE_ENV':'"production"'},
    });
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
        return route.fulfill({contentType:'text/html', body:'<!doctype html><div id="app"></div><script type="module" src="/test.js"></script>'});
      }
      if (url.pathname === '/test.js') return route.fulfill({contentType:'text/javascript',body:bundle.outputFiles[0].text});
      const bookmarks = /^\/api\/v1\/bookmarks\/(get|set|list)$/.test(url.pathname);
      if (!bookmarks && !url.pathname.startsWith('/api/v1/me/')) return route.fulfill({status:404,body:''});
      try {
        const headers = await req.allHeaders();
        const res = await worker.fetch(url.href, { method:req.method(), headers, body:req.postData() ?? undefined });
        if (!bookmarks && res.status === 200 && active >= 0 && !verified.has(active)) {
          const forbidden = await worker.fetch(url.href, {
            method:'GET', headers:{...headers, origin:'https://other.invalid'},
          });
          const anonymous = await worker.fetch(url.href);
          if (forbidden.status !== 403 || anonymous.status !== 401) return route.abort();
          verified.add(active);
        }
        return await route.fulfill({status:res.status,headers:Object.fromEntries(res.headers),body:await res.text()});
      } catch {
        return route.abort();
      }
    });
    const start = origin + '/?fixture=account#reply';
    await page.goto(start);
    await page.waitForFunction(() => window.Clerk?.loaded, null, {timeout:25000});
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
      const result = await page.evaluate(async () => {
        window.fixture = window.makeSession();
        const session = window.Clerk.session;
        const old = await session.getToken();
        await new Promise(resolve => setTimeout(resolve,1200));
        const fresh = await session.getToken({skipCache:true});
        const claims = session.lastActiveToken?.jwt?.claims;
        const valid = claims?.sid === session.id && claims?.sub === session.user.id;
        const role = await window.fixture.read('consultation-role');
        const membership = await window.fixture.read('membership');
        return {valid, refreshed:!!fresh && old !== fresh, role, membership};
      });
      check(result.valid && result.refreshed && result.role.isAdmin === (i === 1) &&
        verified.has(i) && result.membership.configured && result.membership.isPro === expectedPro[i] &&
        result.membership.isAdmin === (i === 1), 'SESSION_MISMATCH');
      check(page.url() === start, 'RETURN_URL_CHANGED');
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
    console.log('Real test accounts passed browser bookmark isolation, alias lookup and replay checks.');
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
