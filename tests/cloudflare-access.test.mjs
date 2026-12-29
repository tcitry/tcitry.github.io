import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const account = 'a'.repeat(32);
const other = 'b'.repeat(32);
const site = { account_id: account, name: 'private-fixture-worker' };
const commands = [
  ['whoami', '--json'], ['deployments', 'list', '--name', site.name, '--json'],
  ['queues', 'list'], ['d1', 'list', '--json'], ['r2', 'bucket', 'list'],
];

// Run a copy of the real entry point in a synthetic checkout with no real CLI,
// saved login, or project environment. The fake logs only test assertions.
const fakeCli = `
import { appendFileSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
const root = new URL('../../../', import.meta.url);
const options = JSON.parse(readFileSync(new URL('fixture.json', root)));
const args = process.argv.slice(2, -2);
const flag = process.argv.at(-2);
const envFile = process.argv.at(-1);
const cwd = process.cwd();
const isolated = flag === '--env-file' && realpathSync(dirname(envFile)) === cwd &&
  readFileSync(envFile, 'utf8') === '' && process.env.CLOUDFLARE_ACCOUNT_ID === 'a'.repeat(32) &&
  process.env.CI === '1' && process.env.WRANGLER_SEND_METRICS === 'false' &&
  process.env.HTTPS_PROXY === 'http://proxy.example.invalid' && process.env.no_proxy === 'localhost' &&
  process.env.SSL_CERT_FILE === 'fixture-ca.pem' && process.env.NODE_USE_ENV_PROXY === '1' &&
  realpathSync(dirname(process.env.WRANGLER_LOG_PATH)) === cwd &&
  !Object.values(process.env).some(value => value.includes('private-poison')) &&
  !process.env.CF_ACCOUNT_ID && JSON.parse(readFileSync('wrangler.json')).send_metrics === false;
appendFileSync(new URL('calls', root), JSON.stringify({ args, cwd, isolated }) + '\\n');
appendFileSync(join(cwd, 'wrangler.log'), 'private-log');
console.error('private-stderr and private-token');
if (options.fail?.includes(args[0])) {
  console.log('private-failure');
  process.exitCode = 1;
} else if (options.malformed === args[0]) {
  console.log('private-malformed-json');
} else if (args[0] === 'whoami') {
  console.log(JSON.stringify({
    loggedIn: true, authType: 'OAuth Token', email: 'private-user@example.invalid',
    accounts: [{id: 'b'.repeat(32)}, {id: 'a'.repeat(32), name: 'private-account'}], ...options.user,
  }));
} else if (args[0] === 'deployments') {
  console.log(JSON.stringify(options.deployments ?? [{id: 'private-deployment'}]));
} else if (args[0] === 'd1') {
  console.log(JSON.stringify(options.databases ?? []));
} else {
  console.log('private-resource');
}
`;

function run(t, options = {}, args = ['--read-only']) {
  const folder = mkdtempSync(join(tmpdir(), 'access-test-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const root = join(folder, 'app');
  const script = join(root, 'scripts/check-migration-access.mjs');
  const local = join(root, 'node_modules/wrangler');
  mkdirSync(join(root, 'scripts'), { recursive: true });
  mkdirSync(join(local, 'wrangler-dist'), { recursive: true });
  copyFileSync(new URL('../scripts/check-migration-access.mjs', import.meta.url), script);
  const write = (path, data) => writeFileSync(join(root, path), JSON.stringify(data));
  write('wrangler.jsonc', options.site ?? site);
  write('package.json', { devDependencies: { wrangler: '4.0.0' } });
  write('package-lock.json', { packages: { 'node_modules/wrangler': { version: '4.0.0' } } });
  write('node_modules/wrangler/package.json', {
    name: 'wrangler', version: options.version ?? '4.0.0', type: 'module',
  });
  writeFileSync(join(local, 'wrangler-dist/cli.js'), fakeCli);
  write('fixture.json', options);
  const env = {
    HOME: folder, PATH: process.env.PATH, CLOUDFLARE_ACCOUNT_ID: other, CF_ACCOUNT_ID: other,
    HTTPS_PROXY: 'http://proxy.example.invalid', no_proxy: 'localhost',
    SSL_CERT_FILE: 'fixture-ca.pem', NODE_USE_ENV_PROXY: '1',
  };
  for (const key of ['CLOUDFLARE_API_TOKEN', 'CF_API_TOKEN', 'CLOUDFLARE_API_KEY', 'CF_API_KEY',
    'CLOUDFLARE_EMAIL', 'CF_EMAIL', 'CLOUDFLARE_API_BASE_URL', 'WRANGLER_TOKEN_URL', 'CONVEX_DEPLOY_KEY',
    'WRANGLER_LOG_PATH', 'CLOUDFLARE_ENV', 'GITHUB_TOKEN', 'OTHER_SECRET']) env[key] = 'private-poison';
  const result = spawnSync(process.execPath, [script, ...args], { cwd: root, env, encoding: 'utf8' });
  assert.equal(result.stderr, '');
  assert.doesNotMatch(result.stdout, /private-|example\.invalid|[ab]{32}|migration-access-|access-test-/);
  const report = JSON.parse(result.stdout);
  const calls = existsSync(join(root, 'calls'))
    ? readFileSync(join(root, 'calls'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
    : [];
  assert.ok(calls.every(c => c.isolated && c.cwd !== root && !existsSync(c.cwd)));
  assert.deepEqual(calls.map(c => c.args), commands.slice(0, calls.length));
  return { status: result.status, report, count: calls.length };
}

test('requires exactly --read-only and checks site configuration and CLI pin before invoking any command', t => {
  for (const args of [[], ['--read-only', '--name', 'private-other'], ['--write']]) {
    const { status, report, count } = run(t, {}, args);
    assert.equal(status, 2);
    assert.deepEqual(report.failures, ['READ_ONLY_REQUIRED']);
    assert.equal(count, 0);
  }
  for (const [options, reason] of [
    [{site: {...site, account_id: 'wrong'}}, 'SITE_CONFIG_INVALID'],
    [{site: {...site, name: '--help'}}, 'SITE_CONFIG_INVALID'],
    [{version: '5.0.0'}, 'WRANGLER_NOT_PINNED'],
  ]) {
    const { status, report, count } = run(t, options);
    assert.equal(status, 1);
    assert.deepEqual(report.failures, [reason]);
    assert.equal(count, 0);
  }
});

test('only the five read-only commands run, with a clean environment, in a disposable directory', t => {
  assert.deepEqual(run(t), {
    status: 0, count: 5,
    report: {ok: true, oauth: true, account: true, deployments: true, queues: true, d1: true, r2: true, failures: []},
  });
});

test('a failed login, API token or unrelated OAuth account prevents all resource access', t => {
  for (const [options, reason] of [
    [{fail: ['whoami']}, 'WHOAMI_FAILED'],
    [{malformed: 'whoami'}, 'WHOAMI_FAILED'],
    [{user: {loggedIn: false}}, 'WHOAMI_FAILED'],
    [{user: {authType: 'User API Token'}}, 'OAUTH_REQUIRED'],
    [{user: {accounts: [{id: other, name: account}]}}, 'ACCOUNT_MISMATCH'],
    [{user: {accounts: null}}, 'ACCOUNT_MISMATCH'],
  ]) {
    const { status, report, count } = run(t, options);
    assert.equal(status, 1);
    assert.equal(count, 1);
    assert.deepEqual(report.failures, [reason]);
    assert.equal(report.ok || report.account || report.deployments || report.queues || report.d1 || report.r2, false);
  }
});

test('an inaccessible site or empty deployment history stops account-wide checks', t => {
  for (const options of [{fail: ['deployments']}, {deployments: []}]) {
    const { status, report, count } = run(t, options);
    assert.equal(status, 1);
    assert.equal(count, 2);
    assert.deepEqual(report.failures, ['SITE_DEPLOYMENTS_UNCONFIRMED']);
    assert.equal(report.deployments, false);
  }
});

test('independent checks report enum errors without forwarding stdout, stderr, other identities or logs', t => {
  const result = run(t, {fail: ['queues', 'r2'], malformed: 'd1'});
  assert.deepEqual(result, {
    status: 1, count: 5,
    report: {ok: false, oauth: true, account: true, deployments: true, queues: false, d1: false, r2: false,
      failures: ['QUEUES_LIST_FAILED', 'D1_LIST_FAILED', 'R2_LIST_FAILED']},
  });
  const {report} = run(t, {fail: ['d1']});
  assert.ok(report.queues && !report.d1 && report.r2);
  assert.deepEqual(report.failures, ['D1_LIST_FAILED']);
});
