import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const readJson = async file => JSON.parse(await readFile(join(root, file), 'utf8'));
const report = {
  ok: false, oauth: false, account: false, deployments: false,
  queues: false, d1: false, r2: false, failures: [],
};
const fail = reason => report.failures.push(reason);

async function pinnedWrangler() {
  const expected = (await readJson('package.json')).devDependencies?.wrangler;
  const locked = (await readJson('package-lock.json')).packages?.['node_modules/wrangler']?.version;
  const local = await readJson('node_modules/wrangler/package.json');
  return local.name === 'wrangler' && typeof expected === 'string'
    && local.version === expected && locked === expected;
}

function commandRunner(cwd, accountId, envFile) {
  // R2 bucket list ignores project config. Every child must get the same
  // account explicitly, without inheriting API tokens or endpoint overrides.
  const env = {
    CI: '1', CLOUDFLARE_ACCOUNT_ID: accountId,
    WRANGLER_SEND_METRICS: 'false', WRANGLER_SEND_ERROR_REPORTS: 'false',
    WRANGLER_NO_SKILLS_UPDATE_PROMPTS: 'true', WRANGLER_LOG_SANITIZE: 'true',
    WRANGLER_LOG_PATH: join(cwd, 'wrangler.log'),
  };
  const network = ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'NODE_USE_ENV_PROXY'];
  const keep = ['PATH', 'HOME', 'XDG_CONFIG_HOME', 'USERPROFILE', 'APPDATA', 'SystemRoot',
    ...network, ...network.map(key => key.toLowerCase())];
  for (const key of keep) {
    if (process.env[key]) env[key] = process.env[key];
  }
  // Invoke the entry point behind bin/wrangler.js directly so the timeout
  // terminates Wrangler itself, including when a listing has no JSON output.
  const cli = join(root, 'node_modules/wrangler/wrangler-dist/cli.js');
  return async (...args) => {
    try {
      const { stdout } = await execute(process.execPath,
        ['--no-warnings', cli, ...args, '--env-file', envFile], {
          cwd, env, timeout: 45_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true,
        });
      return args.includes('--json') ? JSON.parse(stdout) : true;
    } catch {
      // Errors, including JSON parse errors, can contain private output.
      return undefined;
    }
  };
}

async function check() {
  if (process.argv.length !== 3 || process.argv[2] !== '--read-only') return fail('READ_ONLY_REQUIRED');
  const site = await readJson('wrangler.jsonc').catch(() => undefined);
  if (typeof site?.account_id !== 'string' || !/^[a-f0-9]{32}$/.test(site.account_id)
    || typeof site.name !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(site.name)) {
    return fail('SITE_CONFIG_INVALID');
  }
  if (!await pinnedWrangler().catch(() => false)) return fail('WRANGLER_NOT_PINNED');

  let cwd;
  try {
    cwd = await mkdtemp(join(tmpdir(), 'migration-access-'));
    const envFile = join(cwd, 'empty.env');
    const privateFile = { mode: 0o600, flag: 'wx' };
    await writeFile(envFile, '', privateFile);
    // Stop config discovery here, even if an ancestor has a Wrangler project.
    await writeFile(join(cwd, 'wrangler.json'), '{"send_metrics":false}', privateFile);
    const run = commandRunner(cwd, site.account_id, envFile);
    const user = await run('whoami', '--json');
    if (user?.loggedIn !== true) return fail('WHOAMI_FAILED');
    report.oauth = user.authType === 'OAuth Token';
    if (!report.oauth) return fail('OAUTH_REQUIRED');
    report.account = Array.isArray(user.accounts) && user.accounts.some(a => a?.id === site.account_id);
    if (!report.account) return fail('ACCOUNT_MISMATCH');

    const deployments = await run('deployments', 'list', '--name', site.name, '--json');
    report.deployments = Array.isArray(deployments) && deployments.length > 0;
    if (!report.deployments) return fail('SITE_DEPLOYMENTS_UNCONFIRMED');

    report.queues = await run('queues', 'list') === true;
    if (!report.queues) fail('QUEUES_LIST_FAILED');
    report.d1 = Array.isArray(await run('d1', 'list', '--json'));
    if (!report.d1) fail('D1_LIST_FAILED');
    report.r2 = await run('r2', 'bucket', 'list') === true;
    if (!report.r2) fail('R2_LIST_FAILED');
  } catch {
    fail('ISOLATION_FAILED');
  } finally {
    if (cwd) await rm(cwd, { recursive: true, force: true }).catch(() => fail('CLEANUP_FAILED'));
  }
}

await check();
report.ok = report.failures.length === 0;
console.log(JSON.stringify(report));
process.exitCode = report.ok ? 0 : report.failures.includes('READ_ONLY_REQUIRED') ? 2 : 1;
