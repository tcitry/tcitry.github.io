import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const source = new URL('../scripts/preview-build.mjs', import.meta.url);
const previewKey = 'pk_test_' + Buffer.from('dev-fixture.clerk.accounts.dev$').toString('base64');
const productionKey = 'pk_live_' + Buffer.from('clerk.test.invalid$').toString('base64');

function baseEnv(directory, log, npm) {
  return {
    PATH: path.join(directory, 'bin'),
    TMPDIR: path.join(directory, 'tmp'),
    HOME: directory,
    npm_execpath: npm,
    FIXTURE_LOG: log,
    BLOG_CONTENT_REPOSITORY: 'test-owner/private-content',
    BLOG_READ_TOKEN: 'test-private-token-123',
    HEROUI_AUTH_TOKEN: 'test-pro-token-456',
    SKIP_DEPENDENCY_INSTALL: '1',
    WORKERS_CI: '1',
    WORKERS_CI_BRANCH: 'feature/preview',
    PREVIEW_PUBLIC_CLERK_PUBLISHABLE_KEY: previewKey,
    PREVIEW_PUBLIC_CONVEX_URL: 'https://staging-fixture-123.convex.cloud',
    PREVIEW_AI_SEARCH_PUBLIC_URL: 'https://fixture.search.ai.cloudflare.com/search',
    PREVIEW_CONVEX_DEPLOY_KEY: 'dev:staging-fixture-123|fixture-secret',
  };
}

async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'preview-build-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(path.join(directory, 'scripts'));
  await mkdir(path.join(directory, 'bin'));
  await mkdir(path.join(directory, 'tmp'));
  const script = path.join(directory, 'scripts/preview-build.mjs');
  await copyFile(source, script);
  for (const file of ['reader-config.mjs', 'workers-build-shared.mjs', 'ci-branch.mjs']) {
    await copyFile(new URL(`../scripts/${file}`, import.meta.url), path.join(directory, 'scripts', file));
  }
  await mkdir(path.join(directory, 'src/lib'), { recursive: true });
  await copyFile(new URL('../src/lib/public-ai-search-url.mjs', import.meta.url), path.join(directory, 'src/lib/public-ai-search-url.mjs'));
  await writeFile(path.join(directory, 'wrangler.jsonc'), JSON.stringify({
    vars: {
      PUBLIC_CLERK_PUBLISHABLE_KEY: productionKey,
      PUBLIC_CONVEX_URL: 'https://hushed-mallard-700.convex.cloud',
    },
  }));
  const log = path.join(directory, 'commands.jsonl');
  const readerEnv = `
    backend: process.env.BLOG_BACKEND, siteEnvironment: process.env.PUBLIC_SITE_ENV,
    clerkKey: process.env.PUBLIC_CLERK_PUBLISHABLE_KEY, search: process.env.AI_SEARCH_PUBLIC_URL,
    proToken: !!process.env.HEROUI_AUTH_TOKEN, contentToken: !!process.env.BLOG_READ_TOKEN,
    restricted: Object.keys(process.env).filter(name =>
      /CONVEX|INDEXNOW|CLOUDFLARE_|^(PREVIEW_)?CF_|CLERK_SECRET|CLERK_JWT|BLOG_BACKEND_(WORKER|D1_ID)|SENTRY_|GITHUB_TOKEN/.test(name)),`;
  await writeFile(path.join(directory, 'bin/git'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('clone')) fs.mkdirSync(args.at(-1), { recursive: true });
fs.appendFileSync(process.env.FIXTURE_LOG, JSON.stringify({ command: 'git', args, ${readerEnv} }) + '\\n');
if (args.includes('rev-parse')) console.log('e'.repeat(40));
`, { mode: 0o700 });
  const npm = path.join(directory, 'npm.mjs');
  await writeFile(npm, `
import fs from 'node:fs';
const args = process.argv.slice(2);
const script = args.at(-1);
fs.appendFileSync(process.env.FIXTURE_LOG, JSON.stringify({ command: 'npm', args, ${readerEnv}
  contentPin: process.env.BLOG_CONTENT_COMMIT ?? null,
  clerk: process.env.PUBLIC_CLERK_PUBLISHABLE_KEY?.slice(0, 7) ?? null,
  convex: process.env.PUBLIC_CONVEX_URL ?? null,
  convexDeployKey: process.env.CONVEX_DEPLOY_KEY ?? null }) + '\\n');
if (process.env.FIXTURE_FAIL === script) process.exit(1);
`);
  const env = baseEnv(directory, log, npm);
  return {
    directory, env,
    async run(overrides = {}) {
      let result;
      try {
        result = { ...await execute(process.execPath, [script], { env: { ...env, ...overrides }, cwd: directory }), code: 0 };
      } catch (error) {
        result = { stdout: error.stdout, stderr: error.stderr, code: error.code };
      }
      let commands = [];
      try { commands = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line)); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      return { ...result, commands, output: result.stdout + result.stderr };
    },
  };
}

test('preview build rejects main and misconfigured PREVIEW_* values before any command runs', async t => {
  const context = await fixture(t);
  const mainBranch = await context.run({ WORKERS_CI_BRANCH: 'main' });
  assert.equal(mainBranch.code, 1);
  assert.match(mainBranch.output, /must not run on main/);
  const productionConvex = await context.run({ PREVIEW_PUBLIC_CONVEX_URL: 'https://hushed-mallard-700.convex.cloud' });
  assert.equal(productionConvex.code, 1);
  assert.match(productionConvex.output, /must not target the production Convex deployment/);
  const productionKeyResult = await context.run({ PREVIEW_PUBLIC_CLERK_PUBLISHABLE_KEY: productionKey });
  assert.equal(productionKeyResult.code, 1);
  assert.match(productionKeyResult.output, /pk_test/);
  assert.deepEqual(mainBranch.commands, []);
});

test('Cloudflare preview rejects main, production Clerk and missing preview values before checkout', async t => {
  const context = await fixture(t);
  delete context.env.PREVIEW_PUBLIC_CONVEX_URL;
  delete context.env.PREVIEW_CONVEX_DEPLOY_KEY;
  for (const [overrides, expected] of [
    [{ WORKERS_CI_BRANCH: 'main' }, /must not run on main/],
    [{ PREVIEW_PUBLIC_CLERK_PUBLISHABLE_KEY: productionKey }, /pk_test/],
    [{ PREVIEW_PUBLIC_CLERK_PUBLISHABLE_KEY: '' }, /PREVIEW_PUBLIC_CLERK_PUBLISHABLE_KEY/],
    [{ PREVIEW_AI_SEARCH_PUBLIC_URL: '' }, /PREVIEW_AI_SEARCH_PUBLIC_URL/],
    [{ PREVIEW_AI_SEARCH_PUBLIC_URL: 'https://production.search.ai.cloudflare.com' }, /PREVIEW_AI_SEARCH_PUBLIC_URL/],
  ]) {
    const result = await context.run({
      BLOG_BACKEND: 'cloudflare', PUBLIC_CLERK_PUBLISHABLE_KEY: productionKey,
      AI_SEARCH_PUBLIC_URL: 'https://production.search.ai.cloudflare.com/search', ...overrides,
    });
    assert.equal(result.code, 1);
    assert.match(result.output, expected);
    assert.deepEqual(result.commands, []);
  }
});

test('Cloudflare preview seals only the isolated preview reader without Convex or deploy credentials', async t => {
  const context = await fixture(t);
  delete context.env.PREVIEW_PUBLIC_CONVEX_URL;
  delete context.env.PREVIEW_CONVEX_DEPLOY_KEY;
  const result = await context.run({
    BLOG_BACKEND: 'cloudflare', PUBLIC_CLERK_PUBLISHABLE_KEY: productionKey,
    AI_SEARCH_PUBLIC_URL: 'https://production.search.ai.cloudflare.com/search',
    BLOG_BACKEND_WORKER: 'fixture-production', BLOG_BACKEND_D1_ID: 'production-id',
    PREVIEW_BLOG_BACKEND_WORKER: 'fixture-preview', PREVIEW_BLOG_BACKEND_D1_ID: 'preview-id',
    CLOUDFLARE_API_TOKEN: 'production-token', PREVIEW_CLOUDFLARE_API_TOKEN: 'preview-token',
    CLERK_SECRET_KEY: 'production-clerk-secret', INDEXNOW_RELEASE_SECRET: 'production-signing-secret',
    PUBLIC_SENTRY_DSN: 'production-sentry', GITHUB_TOKEN: 'fixture-github-token',
  });
  assert.equal(result.code, 0, result.output);
  const steps = result.commands.filter(command => command.command === 'npm');
  assert.deepEqual(steps.map(step => step.args), [
    ['run', 'setup:cloudflare'], ['run', 'build'], ['run', 'check:cloudflare'], ['run', 'test:cloudflare'], ['run', 'finalize-preview-build'],
  ]);
  assert.deepEqual(steps.map(step => step.contentPin), [null, null, null, null, 'e'.repeat(40)]);
  for (const command of result.commands) {
    const script = command.command === 'npm' ? command.args.at(-1) : undefined;
    const reader = ['build', 'check:cloudflare', 'finalize-preview-build'].includes(script);
    assert.equal(command.clerkKey, reader ? previewKey : undefined);
    assert.equal(command.search, reader ? context.env.PREVIEW_AI_SEARCH_PUBLIC_URL : undefined);
    assert.equal(command.backend, script === 'test:cloudflare' ? undefined : 'cloudflare');
    assert.equal(command.siteEnvironment, script === 'test:cloudflare' ? undefined : 'preview');
    assert.equal(command.contentToken, command.args.includes('clone'));
    assert.equal(command.proToken, script === 'setup:cloudflare');
    assert.deepEqual(command.restricted, []);
  }
  assert.match(result.output, /Preview build verified/);
  assert.doesNotMatch(result.output, /production-|preview-token|fixture-github-token|pk_live_/);
  assert.deepEqual(await readdir(path.join(context.directory, 'tmp')), []);
});

test('preview build ignores ambient production credentials and maps staging reader values through npm', async t => {
  const context = await fixture(t);
  const result = await context.run({
    CONVEX_DEPLOY_KEY: 'prod:hushed-mallard-700|ambient-prod-secret',
    PUBLIC_CLERK_PUBLISHABLE_KEY: productionKey,
    PUBLIC_CONVEX_URL: 'https://hushed-mallard-700.convex.cloud',
    AI_SEARCH_PUBLIC_URL: 'https://fixture.search.ai.cloudflare.com/search',
    CLOUDFLARE_API_TOKEN: 'ambient-cf-token',
    CLERK_SECRET_KEY: 'ambient-clerk-secret',
  });
  assert.equal(result.code, 0, result.output);
  assert.deepEqual(result.commands.filter(command => command.command === 'npm').map(command => command.args), [
    ['run', 'setup'], ['run', 'build'], ['run', 'check'], ['test'], ['run', 'finalize-preview-build'],
  ]);
  const steps = result.commands.filter(command => command.command === 'npm');
  const testStep = steps.find(step => step.args.at(-1) === 'test');
  assert.equal(testStep.siteEnvironment, undefined);
  assert.ok(steps.filter(step => step !== testStep).every(step => step.siteEnvironment === 'preview'));
  for (const step of steps) {
    const script = step.args.at(-1);
    if (script === 'setup' || script === 'test') assert.equal(step.convexDeployKey, null);
    else assert.equal(step.convexDeployKey, null, `${script} must not receive a Convex deploy key during preview build`);
  }
  assert.ok(steps.filter(step => ['build', 'check', 'finalize-preview-build'].includes(step.args.at(-1)))
    .every(step => step.clerk === 'pk_test' && step.convex === 'https://staging-fixture-123.convex.cloud'));
  assert.match(result.output, /Preview build verified/);
  assert.ok(!result.output.includes('ambient-prod-secret'));
  assert.deepEqual(await readdir(path.join(context.directory, 'tmp')), []);
});
