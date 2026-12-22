import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { assetHashes, assertSealedRelease } from '../scripts/release-manifest.mjs';
import { readerBuildIntegration } from '../scripts/reader-build.mjs';
import { createCorpus, jsonBytes } from '../scripts/lib/ai-search-corpus.mjs';

const execute = promisify(execFile);

async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'sealed-release-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const site = path.join(directory, 'site');
  const content = path.join(directory, 'content');
  for (const subdirectory of [content, site, 'site/scripts', 'site/scripts/lib', 'site/dist', 'site/.generated', 'site/node_modules/wrangler/bin', 'site/node_modules/convex/bin']) {
    await mkdir(path.isAbsolute(subdirectory) ? subdirectory : path.join(directory, subdirectory), { recursive: true });
  }
  for (const dependency of ['parse5', 'yaml']) {
    await symlink(path.resolve(path.dirname(fileURLToPath(import.meta.resolve(dependency))), '..'), path.join(site, 'node_modules', dependency), 'dir');
  }
  for (const file of ['release-manifest.mjs', 'verify-release.mjs', 'deploy-verified.mjs', 'theme-package.mjs', 'reader-config.mjs', 'reader-build.mjs', 'finalize-build.mjs', 'draft-routes.mjs', 'legacy-content.mjs', 'route-redirects.mjs', 'route-lifecycle.mjs', 'canonical-links.mjs', 'build-site.mjs', 'verify-convex-target.mjs', 'ci-branch.mjs', 'production-release-guard.mjs', 'docs-section-redirects.mjs']) {
    await copyFile(new URL(`../scripts/${file}`, import.meta.url), path.join(site, 'scripts', file));
  }
  await mkdir(path.join(site, 'src/lib'), {recursive: true});
  await copyFile(new URL('../src/lib/public-ai-search-url.mjs', import.meta.url), path.join(site, 'src/lib/public-ai-search-url.mjs'));
  await copyFile(new URL('../src/lib/public-url.mjs', import.meta.url), path.join(site, 'src/lib/public-url.mjs'));
  await copyFile(new URL('../src/lib/context7-ask.mjs', import.meta.url), path.join(site, 'src/lib/context7-ask.mjs'));
  await copyFile(new URL('../src/lib/markdown-routes.mjs', import.meta.url), path.join(site, 'src/lib/markdown-routes.mjs'));
  await copyFile(new URL('../src/lib/docs-section-shells.mjs', import.meta.url), path.join(site, 'src/lib/docs-section-shells.mjs'));
  await copyFile(new URL('../scripts/lib/indexnow-pages.mjs', import.meta.url), path.join(site, 'scripts/lib/indexnow-pages.mjs'));
  await copyFile(new URL('../scripts/lib/agent-markdown.mjs', import.meta.url), path.join(site, 'scripts/lib/agent-markdown.mjs'));
  await copyFile(new URL('../scripts/lib/ai-search-corpus.mjs', import.meta.url), path.join(site, 'scripts/lib/ai-search-corpus.mjs'));
  await copyFile(new URL('../src/lib/seo-indexing.mjs', import.meta.url), path.join(site, 'src/lib/seo-indexing.mjs'));
  await writeFile(path.join(site, '.gitignore'), 'dist/\n.generated/\nnode_modules/\n.env*\n');
  await writeFile(path.join(site, 'package.json'), '{"type":"module"}');
  await writeFile(path.join(site, 'wrangler.jsonc'), '{"name":"test-worker","assets":{"directory":"./dist"}}');
  await writeFile(path.join(site, 'package.json'), JSON.stringify({ type: 'module', dependencies: { '@tcitry/astro-book': '0.1.1' } }));
  await writeFile(path.join(site, 'package-lock.json'), JSON.stringify({ packages: {
    '': { dependencies: { '@tcitry/astro-book': '0.1.1' } },
    'node_modules/@tcitry/astro-book': { version: '0.1.1', resolved: 'https://registry.npmjs.org/@tcitry/astro-book/-/astro-book-0.1.1.tgz', integrity: 'sha512-' + 'A'.repeat(86) + '==' },
  } }));
  await writeFile(path.join(site, 'dist/index.html'), '<html>production fixture</html>');
  const reader = {
    clerkPublishableKey: 'pk_live_' + Buffer.from('clerk.test.invalid$').toString('base64'),
    clerkIssuerDomain: 'https://clerk.test.invalid', convexUrl: 'https://production-fixture-123.convex.cloud',
    aiSearchUrl: 'https://fixture.search.ai.cloudflare.com/search',
  };
  await writeFile(path.join(site, '.generated/reader-build.json'), JSON.stringify(reader));
  await writeFile(path.join(content, 'post.md'), 'Reviewed content');
  await writeFile(path.join(site, 'scripts/verify-build.mjs'), `
import fs from 'node:fs';
fs.writeFileSync('.generated/verify-env.json', JSON.stringify({ args: process.argv.slice(2), environment: process.env.PUBLIC_SITE_ENV,
  deployToken: !!process.env.CLOUDFLARE_API_TOKEN, contentToken: !!process.env.BLOG_READ_TOKEN, proToken: !!process.env.HEROUI_AUTH_TOKEN,
  convexToken: !!process.env.CONVEX_DEPLOY_KEY, clerkSecret: !!process.env.CLERK_SECRET_KEY }));
if (process.env.FIXTURE_VERIFY_FAIL) process.exit(1);
if (process.env.FIXTURE_REWRITE_ASSET) fs.writeFileSync('dist/index.html', 'modified during verification');
if (process.env.FIXTURE_REWRITE_CONTENT) fs.writeFileSync(process.env.BLOG_DIR + '/post.md', 'unreviewed content');
fs.writeFileSync('.generated/verification.json', JSON.stringify({ environment: 'production', checkedAt: new Date().toISOString() }));
`);
  await writeFile(path.join(site, 'node_modules/wrangler/bin/wrangler.js'), `
const fs = require('node:fs');
fs.writeFileSync('.generated/deploy-env.json', JSON.stringify({ args: process.argv.slice(2), deployToken: !!process.env.CLOUDFLARE_API_TOKEN,
  contentToken: !!process.env.BLOG_READ_TOKEN, proToken: !!process.env.HEROUI_AUTH_TOKEN, repository: !!process.env.BLOG_CONTENT_REPOSITORY,
  convexToken: !!process.env.CONVEX_DEPLOY_KEY, clerkSecret: !!process.env.CLERK_SECRET_KEY }));
`);
  await writeFile(path.join(site, 'node_modules/convex/bin/main.js'), `
const fs = require('node:fs');
const cp = require('node:child_process');
const args = process.argv.slice(2);
fs.appendFileSync('.generated/convex-env.jsonl', JSON.stringify({ args, deployToken: !!process.env.CLOUDFLARE_API_TOKEN,
  convexToken: !!process.env.CONVEX_DEPLOY_KEY, clerkSecret: !!process.env.CLERK_SECRET_KEY,
  contentToken: !!process.env.BLOG_READ_TOKEN, proToken: !!process.env.HEROUI_AUTH_TOKEN,
  developmentSelection: !!process.env.CONVEX_DEPLOYMENT,
  envFileMatches: fs.readFileSync(args[args.indexOf('--env-file') + 1], 'utf8') === 'CONVEX_DEPLOY_KEY=' + process.env.CONVEX_DEPLOY_KEY + '\\n',
  envFileMode: fs.statSync(args[args.indexOf('--env-file') + 1]).mode & 0o777 }) + '\\n');
if (args[0] === 'env') {
  if (args[2] === 'INDEXNOW_RELEASE_SECRET') {
    console.log('b'.repeat(64));
  } else if (args[2] === 'AI_SEARCH_PUBLIC_URL') {
    if (process.env.FIXTURE_CONVEX_FAIL === 'search-command') {
      console.error('fixture-upstream-private-value', process.env.CONVEX_DEPLOY_KEY);
      process.exit(1);
    }
    console.log(process.env.FIXTURE_AI_SEARCH_URL ?? 'https://fixture.search.ai.cloudflare.com/search');
  } else {
    if (process.env.FIXTURE_CONVEX_FAIL === 'issuer-command') {
      console.error('fixture-clerk-cli-error', process.env.CONVEX_DEPLOY_KEY);
      process.exit(1);
    }
    console.log(process.env.FIXTURE_ISSUER || 'https://clerk.test.invalid');
  }
} else {
  const result = cp.spawnSync(process.execPath, ['scripts/verify-convex-target.mjs'], { stdio: 'inherit', env: {
    ...process.env, CONVEX_DEPLOYMENT_URL: process.env.FIXTURE_TARGET_URL || 'https://production-fixture-123.convex.cloud' } });
  if (result.status !== 0) process.exit(result.status);
  if (process.env.FIXTURE_CONVEX_FAIL === 'push') {
    console.error(process.env.CONVEX_DEPLOY_KEY);
    process.exit(1);
  }
  if (process.env.FIXTURE_CONVEX_FAIL === 'rewrite') fs.writeFileSync('dist/index.html', 'changed during backend deployment');
  fs.writeFileSync('.generated/convex-deployed', '');
}
`);
  await writeFile(path.join(site, 'mock-indexnow.mjs'), `
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
globalThis.fetch = async (endpoint, {method, redirect, headers}) => {
  const signed = headers['x-indexnow-release'];
  const signature = createHmac('sha256', 'b'.repeat(64)).update(signed).digest('hex');
  if (endpoint !== 'https://production-fixture-123.convex.site/indexnow/release' ||
    method !== 'POST' || redirect !== 'error' || headers['x-indexnow-signature'] !== signature ||
    Object.keys(headers).length !== 2) throw Error('Invalid hook');
  const [time, marker, pages] = signed.split(':');
  if (Math.abs(Date.now() - Number(time)) > 60000) throw Error('Expired');
  fs.writeFileSync('.generated/indexnow-args.json', JSON.stringify({marker, pages}));
  return process.env.FIXTURE_INDEXNOW_FAIL ? new Response(null,{status:403}) : new Response('IndexNow: unchanged');
};
`);
  const git = (cwd, args) => execute('git', ['-C', cwd, '-c', 'user.name=Release Fixture', '-c', 'user.email=release@example.invalid', '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args]);
  for (const checkout of [site, content]) {
    await git(checkout, ['init', '--quiet']);
    await git(checkout, ['add', '.']);
    await git(checkout, ['commit', '--quiet', '-m', 'Fixture']);
  }
  const contentCommit = (await git(content, ['rev-parse', 'HEAD'])).stdout.trim();
  const env = { ...process.env, BLOG_DIR: content, BLOG_CONTENT_COMMIT: contentCommit,
    CLOUDFLARE_API_TOKEN: 'fixture-deploy-secret', BLOG_READ_TOKEN: 'fixture-content-secret',
    HEROUI_AUTH_TOKEN: 'fixture-pro-secret', BLOG_CONTENT_REPOSITORY: 'fixture/private',
    PUBLIC_CLERK_PUBLISHABLE_KEY: reader.clerkPublishableKey, PUBLIC_CONVEX_URL: reader.convexUrl,
    AI_SEARCH_PUBLIC_URL: reader.aiSearchUrl,
    CONVEX_DEPLOY_KEY: 'prod:production-fixture-123|fixture-convex-secret',
    CONVEX_DEPLOYMENT: 'dev:development-fixture', CLERK_SECRET_KEY: 'fixture-unused-clerk-secret',
    WORKERS_CI: '1', WORKERS_CI_BRANCH: 'main' };
  return { directory, site, content, contentCommit, git,
    async run(script, overrides = {}) {
      try { return { ...await execute(process.execPath, ['--import', './mock-indexnow.mjs', path.join(site, 'scripts', script)], { cwd: site, env: { ...env, ...overrides } }), code: 0 }; }
      catch (error) { return { stdout: error.stdout, stderr: error.stderr, code: error.code }; }
    },
    async manifest() { return JSON.parse(await readFile(path.join(site, '.generated/release.json'), 'utf8')); },
  };
}

async function sealWithAISearch(context) {
  await mkdir(path.join(context.site, 'worker'), { recursive: true });
  await mkdir(path.join(context.site, 'scripts/lib'), { recursive: true });
  await mkdir(path.join(context.site, '.generated/ai-search/documents'), { recursive: true });
  await mkdir(path.join(context.site, 'dist/posts/one'), { recursive: true });
  await copyFile(new URL('../scripts/lib/ai-search-corpus.mjs', import.meta.url), path.join(context.site, 'scripts/lib/ai-search-corpus.mjs'));
  await writeFile(path.join(context.site, 'wrangler.jsonc'), JSON.stringify({ name: 'test-worker', main: 'worker/index.ts', assets: { directory: './dist' } }));
  await writeFile(path.join(context.site, 'worker/index.ts'), 'export default {};\n');
  await writeFile(path.join(context.site, 'dist/indexnow-pages.json'), '[]');
  await writeFile(path.join(context.site, 'dist/blog-release.json'), '{}');
  await writeFile(path.join(context.site, 'dist/posts/one/index.html'), '<html>Published fixture content.</html>');
  await writeFile(path.join(context.site, 'scripts/sync-ai-search.mjs'), `
import fs from 'node:fs';
fs.writeFileSync('.generated/sync-args.json', JSON.stringify(process.argv.slice(2)));
if (process.argv.includes('--dry-run')) {
  if (process.env.FIXTURE_SYNC_FAIL === 'dry-run') {
    console.error('AI Search request failed (HTTP 401).');
    process.exit(1);
  }
  console.log('AI Search dry run: {"upload":1,"waiting":0,"unchanged":0,"delete":0}.');
  process.exit(0);
}
if (process.env.FIXTURE_SYNC_FAIL === 'apply') {
  console.error('AI Search sync source is no longer the current production release; stop this old release and use the current deployment');
  process.exit(1);
}
console.log('AI Search sync completed: 1 indexed articles; 0 withdrawn items removed.');
`);
  await writeFile(path.join(context.site, 'scripts/verify-deployment.mjs'), `
if (process.env.FIXTURE_VERIFY_DEPLOY_FAIL) {
  console.error('Production pages failed verification');
  process.exit(1);
}
console.log('Published site verified.');
`);
  await writeFile(path.join(context.site, 'scripts/verify-ai-search-deployment.mjs'), `
if (process.env.FIXTURE_VERIFY_AI_SEARCH_FAIL) {
  console.error('Production has not switched to this reviewed release');
  process.exit(1);
}
console.log('Production revision and retired API routes verified; article synchronization may proceed.');
`);
  await context.git(context.site, ['add', '.']);
  await context.git(context.site, ['commit', '--quiet', '-m', 'AI Search']);
  const siteCommit = (await context.git(context.site, ['rev-parse', 'HEAD'])).stdout.trim();
  const corpus = createCorpus([{
    kind: 'page', type: 'posts', url: '/posts/one/', title: 'one', html: '<p>Published fixture content.</p>', date: '2026-09-01',
  }], { environment: 'production', revision: { siteCommit, contentCommit: context.contentCommit } });
  await writeFile(path.join(context.site, '.generated/ai-search/manifest.json'), jsonBytes(corpus.manifest));
  await writeFile(path.join(context.site, '.generated/ai-search/references.json'), jsonBytes(corpus.references));
  for (const document of corpus.documents) {
    await writeFile(path.join(context.site, '.generated/ai-search/documents', document.id + '.md'), document.markdown);
  }
  const sealed = await context.run('verify-release.mjs');
  assert.equal(sealed.code, 0, sealed.stderr);
  const manifest = await context.manifest();
  assert.ok(manifest.aiSearch);
  return manifest;
}

test('Asset hashes cover nested and Unicode files and reject symlinks', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'release-assets-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(path.join(directory, '文档'));
  await writeFile(path.join(directory, '文档/index.html'), 'content');
  await writeFile(path.join(directory, 'asset.js'), 'script');
  const initial = await assetHashes(directory);
  assert.deepEqual(Object.keys(initial), ['asset.js', '文档/index.html']);
  await writeFile(path.join(directory, 'asset.js'), 'changed');
  const updated = await assetHashes(directory);
  assert.notEqual(updated['asset.js'], initial['asset.js']);
  assert.equal(updated['文档/index.html'], initial['文档/index.html']);
  await symlink(path.join(directory, 'asset.js'), path.join(directory, 'linked.js'));
  await assert.rejects(assetHashes(directory), /must not contain symlinks/);
});

test('A sealed release deploys exactly its assets without needing the temporary content checkout', async t => {
  const context = await fixture(t);
  const verified = await context.run('verify-release.mjs');
  assert.equal(verified.code, 0, verified.stderr);
  const manifest = await context.manifest();
  assert.equal(manifest.contentCommit, context.contentCommit);
  const verification = JSON.parse(await readFile(path.join(context.site, '.generated/verify-env.json'), 'utf8'));
  assert.deepEqual(verification, { args: ['--env', 'production'], environment: 'production', deployToken: false, contentToken: false, proToken: false, convexToken: false, clerkSecret: false });
  for (const privateValue of [context.directory, 'fixture-deploy-secret', 'fixture-content-secret', 'fixture-pro-secret', 'fixture/private']) {
    assert.ok(!JSON.stringify(manifest).includes(privateValue));
  }
  await rm(context.content, { recursive: true });
  const deployed = await context.run('deploy-verified.mjs', { BLOG_DIR: '',
    FIXTURE_AI_SEARCH_URL: 'https://fixture.search.ai.cloudflare.com/chat/completions/' });
  assert.equal(deployed.code, 0, deployed.stderr);
  const deployment = JSON.parse(await readFile(path.join(context.site, '.generated/deploy-env.json'), 'utf8'));
  assert.deepEqual(deployment, { args: ['deploy'], deployToken: true, contentToken: false, proToken: false, repository: false, convexToken: false, clerkSecret: false });
  const convexCommands = (await readFile(path.join(context.site, '.generated/convex-env.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(convexCommands.length, 3);
  assert.ok(convexCommands.every(command => command.convexToken && !command.deployToken && !command.clerkSecret && !command.contentToken && !command.proToken && !command.developmentSelection));
  assert.ok(convexCommands.every(command => command.envFileMatches && command.envFileMode === 0o600));
  assert.deepEqual(convexCommands.slice(0, 2).map(command => command.args.slice(0, 3)), [
    ['env', 'get', 'CLERK_FRONTEND_API_URL'], ['env', 'get', 'AI_SEARCH_PUBLIC_URL'],
  ]);
  assert.ok(convexCommands[2].args.includes('--codegen'));
  assert.ok(convexCommands[2].args.includes('disable'));
  assert.ok(convexCommands[2].args.includes('--cmd-url-env-var-name'));
  await assert.rejects(readFile(path.join(context.site, '.generated/convex-release.env')), { code: 'ENOENT' });
  assert.match(deployed.stdout, /without rebuilding/);
  assert.match(deployed.stdout, /Checking the production Clerk issuer in Convex/);
  assert.doesNotMatch(deployed.stdout + deployed.stderr, /https:\/\/clerk\.test\.invalid|https:\/\/fixture\.search\.ai\.cloudflare\.com/);
  await writeFile(path.join(context.site, 'dist/index.html'), 'unverified changes');
  await rm(path.join(context.site, '.generated/deploy-env.json'));
  const rejected = await context.run('deploy-verified.mjs');
  assert.equal(rejected.code, 1);
  assert.match(rejected.stderr, /assets changed after verification/);
  await assert.rejects(readFile(path.join(context.site, '.generated/deploy-env.json')), { code: 'ENOENT' });
});

test('Sealing rejects a dirty or changed content checkout and invalidates old seals on failure', async t => {
  const context = await fixture(t);
  const verified = await context.run('verify-release.mjs');
  assert.equal(verified.code, 0, verified.stderr);
  const mismatch = await context.run('verify-release.mjs', { BLOG_CONTENT_COMMIT: 'b'.repeat(40) });
  assert.equal(mismatch.code, 1);
  assert.match(mismatch.stderr, /Content does not match BLOG_CONTENT_COMMIT/);
  await assert.rejects(context.manifest(), { code: 'ENOENT' });
  const rewritten = await context.run('verify-release.mjs', { FIXTURE_REWRITE_CONTENT: '1' });
  assert.equal(rewritten.code, 1);
  assert.match(rewritten.stderr, /clean, isolated checkout/);
  await assert.rejects(context.manifest(), { code: 'ENOENT' });
});

test('Sealing rejects assets modified during verification and deployment rejects changed configuration', async t => {
  const context = await fixture(t);
  const rewritten = await context.run('verify-release.mjs', { FIXTURE_REWRITE_ASSET: '1' });
  assert.equal(rewritten.code, 1);
  assert.match(rewritten.stderr, /Assets changed during verification/);
  await assert.rejects(context.manifest(), { code: 'ENOENT' });
  const verified = await context.run('verify-release.mjs');
  assert.equal(verified.code, 0, verified.stderr);
  const manifest = await context.manifest();
  await writeFile(path.join(context.site, 'wrangler.jsonc'), '{"name":"another-worker"}');
  await assert.rejects(assertSealedRelease(context.site, manifest), /clean, isolated checkout/);
  await context.git(context.site, ['commit', '--quiet', '-am', 'Change target']);
  await assert.rejects(assertSealedRelease(context.site, manifest), /siteCommit changed after verification/);
});

test('Backend failures, a mismatched canonical target or issuer stop Worker upload', async t => {
  for (const overrides of [
    { FIXTURE_CONVEX_FAIL: 'issuer-command' },
    { FIXTURE_ISSUER: 'https://another.test.invalid' },
    { FIXTURE_TARGET_URL: 'https://development-fixture.convex.cloud' },
    { FIXTURE_CONVEX_FAIL: 'push' },
    { FIXTURE_CONVEX_FAIL: 'rewrite' },
    { CONVEX_DEPLOY_KEY: 'dev:production-fixture-123|fixture-secret' },
    { PUBLIC_CLERK_PUBLISHABLE_KEY: 'pk_test_fixture' },
    { PUBLIC_CONVEX_URL: 'https://another-deployment.convex.cloud' },
    { AI_SEARCH_PUBLIC_URL: '' },
    { AI_SEARCH_PUBLIC_URL: 'https://other.search.ai.cloudflare.com/search' },
  ]) {
    const context = await fixture(t);
    assert.equal((await context.run('verify-release.mjs')).code, 0);
    const rejected = await context.run('deploy-verified.mjs', overrides);
    assert.equal(rejected.code, 1, rejected.stdout + rejected.stderr);
    assert.ok(!(rejected.stdout + rejected.stderr).includes('fixture-convex-secret'));
    await assert.rejects(readFile(path.join(context.site, '.generated/deploy-env.json')), { code: 'ENOENT' });
    await assert.rejects(readFile(path.join(context.site, '.generated/convex-release.env')), { code: 'ENOENT' });
  }
});

test('A quiet Convex env check still reports redacted CLI output when it fails', async t => {
  const context = await fixture(t);
  assert.equal((await context.run('verify-release.mjs')).code, 0);
  const rejected = await context.run('deploy-verified.mjs', { FIXTURE_CONVEX_FAIL: 'issuer-command' });
  assert.equal(rejected.code, 1);
  const output = rejected.stdout + rejected.stderr;
  assert.match(output, /Checking the production Clerk issuer in Convex failed/);
  assert.match(output, /fixture-clerk-cli-error/);
  assert.match(output, /\[redacted\]/);
  assert.doesNotMatch(output, /fixture-convex-secret/);
  await assert.rejects(readFile(path.join(context.site, '.generated/deploy-env.json')), { code: 'ENOENT' });
  await assert.rejects(readFile(path.join(context.site, '.generated/convex-release.env')), { code: 'ENOENT' });
});

test('Missing, unreadable or mismatched Convex Search configuration stops both deployments without logging values', async t => {
  const context = await fixture(t);
  assert.equal((await context.run('verify-release.mjs')).code, 0);
  for (const overrides of [
    {FIXTURE_AI_SEARCH_URL: ''},
    {FIXTURE_AI_SEARCH_URL: 'https://other.search.ai.cloudflare.com/search'},
    {FIXTURE_AI_SEARCH_URL: 'https://fixture.search.ai.cloudflare.com/other/../search'},
    {FIXTURE_AI_SEARCH_URL: 'https://fixture.search.ai.cloudflare.com/search\n'},
    {FIXTURE_AI_SEARCH_URL: 'https://user:fixture-upstream-private-value@fixture.search.ai.cloudflare.com/search'},
    {FIXTURE_AI_SEARCH_URL: 'https://fixture.search.ai.cloudflare.com/search?token=fixture-upstream-private-value'},
  ]) {
    await rm(path.join(context.site, '.generated/convex-env.jsonl'), {force: true});
    const rejected = await context.run('deploy-verified.mjs', overrides);
    assert.equal(rejected.code, 1);
    assert.match(rejected.stderr, /Set AI_SEARCH_PUBLIC_URL.*same AI Search Public endpoint.*build AI_SEARCH_PUBLIC_URL/);
    assert.doesNotMatch(rejected.stdout + rejected.stderr, /fixture-convex-secret|fixture-upstream-private-value/);
    const commands = (await readFile(path.join(context.site, '.generated/convex-env.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.deepEqual(commands.map(command => command.args.slice(0, 3)), [
      ['env', 'get', 'CLERK_FRONTEND_API_URL'], ['env', 'get', 'AI_SEARCH_PUBLIC_URL'],
    ], 'Only read-only environment checks run; neither environment writes nor Convex deploy start');
    for (const file of ['convex-deployed', 'deploy-env.json', 'convex-release.env']) {
      await assert.rejects(readFile(path.join(context.site, '.generated', file)), {code: 'ENOENT'});
    }
  }
});

test('An unreadable quiet Convex Search env get still reports redacted CLI output and the configuration error', async t => {
  const context = await fixture(t);
  assert.equal((await context.run('verify-release.mjs')).code, 0);
  const rejected = await context.run('deploy-verified.mjs', { FIXTURE_CONVEX_FAIL: 'search-command' });
  assert.equal(rejected.code, 1);
  const output = rejected.stdout + rejected.stderr;
  assert.match(output, /Checking the production AI Search endpoint in Convex/);
  assert.match(output, /fixture-upstream-private-value/);
  assert.match(output, /\[redacted\]/);
  assert.match(rejected.stderr, /Set AI_SEARCH_PUBLIC_URL.*same AI Search Public endpoint.*build AI_SEARCH_PUBLIC_URL/);
  assert.doesNotMatch(output, /fixture-convex-secret/);
  const commands = (await readFile(path.join(context.site, '.generated/convex-env.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(commands.map(command => command.args.slice(0, 3)), [
    ['env', 'get', 'CLERK_FRONTEND_API_URL'], ['env', 'get', 'AI_SEARCH_PUBLIC_URL'],
  ]);
  for (const file of ['convex-deployed', 'deploy-env.json', 'convex-release.env']) {
    await assert.rejects(readFile(path.join(context.site, '.generated', file)), {code: 'ENOENT'});
  }
});

test('Production sealing rejects configuration changes after the build', async t => {
  const context = await fixture(t);
  const rejected = await context.run('verify-release.mjs', { PUBLIC_CONVEX_URL: 'https://another-deployment.convex.cloud' });
  assert.equal(rejected.code, 1);
  assert.match(rejected.stderr, /differs from the compiled assets/);
  await assert.rejects(context.manifest(), { code: 'ENOENT' });
  const searchChanged = await context.run('verify-release.mjs', { AI_SEARCH_PUBLIC_URL: 'https://other.search.ai.cloudflare.com/search' });
  assert.equal(searchChanged.code, 1);
  assert.match(searchChanged.stderr, /differs from the compiled assets/);
  await assert.rejects(context.manifest(), { code: 'ENOENT' });
});

test('Changing ignored env files during compilation cannot replace the captured build configuration or create a release seal', async t => {
  const context = await fixture(t);
  const captured = JSON.parse(await readFile(path.join(context.site, '.generated/reader-build.json'), 'utf8'));
  assert.equal((await context.run('verify-release.mjs')).code, 0);
  const integration = readerBuildIntegration({ root: context.site, production: true, readerConfig: captured });
  await integration.hooks['astro:build:start']();
  await assert.rejects(context.manifest(), { code: 'ENOENT' });
  await assert.rejects(readFile(path.join(context.site, '.generated/reader-build.json')), { code: 'ENOENT' });

  // Vite has captured configuration A. An ignored file switches to B before the
  // compilation completes, which must not change what the build snapshot says.
  await writeFile(path.join(context.site, '.env.production.local'),
    `PUBLIC_CLERK_PUBLISHABLE_KEY=${captured.clerkPublishableKey}\nPUBLIC_CONVEX_URL=https://another-deployment.convex.cloud\n`);
  await integration.hooks['astro:build:done']();
  assert.deepEqual(JSON.parse(await readFile(path.join(context.site, '.generated/reader-build.json'), 'utf8')), captured);

  const overrides = { PUBLIC_SITE_ENV: 'production', PUBLIC_CLERK_PUBLISHABLE_KEY: undefined, PUBLIC_CONVEX_URL: undefined };
  const finalized = await context.run('finalize-build.mjs', overrides);
  assert.equal(finalized.code, 1);
  assert.match(finalized.stderr, /differs from the compiled assets/);
  assert.deepEqual(JSON.parse(await readFile(path.join(context.site, '.generated/reader-build.json'), 'utf8')), captured);
  const rejected = await context.run('verify-release.mjs', overrides);
  assert.equal(rejected.code, 1);
  assert.match(rejected.stderr, /differs from the compiled assets/);
  await assert.rejects(context.manifest(), { code: 'ENOENT' });
});

test('A preview build invalidates the previous production seal without creating a production snapshot', async t => {
  const context = await fixture(t);
  assert.equal((await context.run('verify-release.mjs')).code, 0);
  const integration = readerBuildIntegration({ root: context.site, production: false, readerConfig: {} });
  await integration.hooks['astro:build:start']();
  await integration.hooks['astro:build:done']();
  await assert.rejects(context.manifest(), { code: 'ENOENT' });
  await assert.rejects(readFile(path.join(context.site, '.generated/reader-build.json')), { code: 'ENOENT' });
});

test('AI Search dry-run and online API verification remain hard failures', async t => {
  const account = { CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32) };
  const dryRun = await fixture(t);
  await sealWithAISearch(dryRun);
  const rejectedPlan = await dryRun.run('deploy-verified.mjs', { ...account, FIXTURE_SYNC_FAIL: 'dry-run' });
  assert.equal(rejectedPlan.code, 1, rejectedPlan.stdout + rejectedPlan.stderr);
  assert.match(rejectedPlan.stdout + rejectedPlan.stderr, /Checking AI Search access and the article sync plan failed/);
  await assert.rejects(readFile(path.join(dryRun.site, '.generated/deploy-env.json')), { code: 'ENOENT' });
  await assert.rejects(readFile(path.join(dryRun.site, '.generated/convex-deployed')), { code: 'ENOENT' });

  const pages = await fixture(t);
  await sealWithAISearch(pages);
  const rejectedPages = await pages.run('deploy-verified.mjs', { ...account, FIXTURE_VERIFY_DEPLOY_FAIL: '1' });
  assert.equal(rejectedPages.code, 1, rejectedPages.stdout + rejectedPages.stderr);
  assert.match(rejectedPages.stdout + rejectedPages.stderr, /Verifying the published site failed/);
  JSON.parse(await readFile(path.join(pages.site, '.generated/deploy-env.json'), 'utf8'));

  const api = await fixture(t);
  await sealWithAISearch(api);
  const rejectedApi = await api.run('deploy-verified.mjs', { ...account, FIXTURE_VERIFY_AI_SEARCH_FAIL: '1' });
  await assert.rejects(readFile(path.join(api.site, '.generated/indexnow-args.json')), {code: 'ENOENT'});
  assert.equal(rejectedApi.code, 1, rejectedApi.stdout + rejectedApi.stderr);
  assert.match(rejectedApi.stdout + rejectedApi.stderr, /Verifying the published AI Search corpus and chat API failed/);
  JSON.parse(await readFile(path.join(api.site, '.generated/deploy-env.json'), 'utf8'));
  assert.deepEqual(JSON.parse(await readFile(path.join(api.site, '.generated/sync-args.json'), 'utf8')), ['--dry-run']);
});

test('AI Search article sync is best-effort after a verified Worker deploy', async t => {
  const account = { CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32) };
  const failed = await fixture(t);
  await sealWithAISearch(failed);
  const incomplete = await failed.run('deploy-verified.mjs', { ...account, FIXTURE_SYNC_FAIL: 'apply' });
  assert.equal(incomplete.code, 0, incomplete.stdout + incomplete.stderr);
  assert.match(incomplete.stdout + incomplete.stderr, /WARNING: AI Search article sync did not finish/);
  assert.match(incomplete.stdout + incomplete.stderr, /ai-search:sync:published/);
  assert.match(incomplete.stdout + incomplete.stderr, /no longer the current production release/);
  assert.deepEqual(JSON.parse(await readFile(path.join(failed.site, '.generated/sync-args.json'), 'utf8')), ['--apply', '--best-effort']);
  JSON.parse(await readFile(path.join(failed.site, '.generated/deploy-env.json'), 'utf8'));
  await readFile(path.join(failed.site, '.generated/convex-deployed'));

  const succeeded = await fixture(t);
  const manifest = await sealWithAISearch(succeeded);
  const complete = await succeeded.run('deploy-verified.mjs', account);
  assert.equal(complete.code, 0, complete.stdout + complete.stderr);
  assert.match(complete.stdout, /IndexNow: unchanged/);
  assert.ok(!(complete.stdout + complete.stderr).includes('b'.repeat(64)));
  assert.deepEqual(JSON.parse(await readFile(path.join(succeeded.site, '.generated/indexnow-args.json'), 'utf8')), {
    marker: manifest.assets['blog-release.json'], pages: manifest.assets['indexnow-pages.json'],
  });
  const unavailable = await succeeded.run('deploy-verified.mjs', {...account, FIXTURE_INDEXNOW_FAIL: '1'});
  assert.equal(unavailable.code, 0);
  assert.match(unavailable.stderr, /WARNING: IndexNow sync incomplete/);
  assert.match(unavailable.stdout, /AI Search sync completed/);
  assert.doesNotMatch(complete.stdout + complete.stderr, /WARNING: AI Search article sync did not finish/);
  assert.deepEqual(JSON.parse(await readFile(path.join(succeeded.site, '.generated/sync-args.json'), 'utf8')), ['--apply', '--best-effort']);
});

async function publishDescendantMain(context) {
  const bare = path.join(context.directory, 'origin.git');
  const newer = path.join(context.directory, 'newer');
  await execute('git', ['init', '--bare', '--quiet', '--initial-branch=main', bare]);
  await context.git(context.site, ['remote', 'add', 'origin', bare]);
  await context.git(context.site, ['push', '--quiet', 'origin', 'HEAD:refs/heads/main']);
  await context.git(context.site, ['clone', '--quiet', bare, newer]);
  await writeFile(path.join(newer, 'newer.txt'), 'newer main\n');
  await context.git(newer, ['add', 'newer.txt']);
  await context.git(newer, ['commit', '--quiet', '-m', 'Newer main']);
  await context.git(newer, ['push', '--quiet', 'origin', 'HEAD:refs/heads/main']);
}

test('An older Workers build does not replace a newer main release', async t => {
  const context = await fixture(t);
  assert.equal((await context.run('verify-release.mjs')).code, 0);
  await publishDescendantMain(context);
  const skipped = await context.run('deploy-verified.mjs');
  assert.equal(skipped.code, 0, skipped.stdout + skipped.stderr);
  assert.match(skipped.stdout, /Skipping this Workers deploy: origin\/main [a-f0-9]{40} already contains sealed release [a-f0-9]{40}/);
  assert.match(skipped.stdout, /must not replace the newer production Worker/);
  await assert.rejects(readFile(path.join(context.site, '.generated/deploy-env.json')), { code: 'ENOENT' });
  await assert.rejects(readFile(path.join(context.site, '.generated/convex-deployed')), { code: 'ENOENT' });
  await assert.rejects(readFile(path.join(context.site, '.generated/convex-release.env')), { code: 'ENOENT' });

  await context.git(context.site, ['branch', '-M', 'main']);
  const manual = await context.run('deploy-verified.mjs', { WORKERS_CI: '', WORKERS_CI_BRANCH: '' });
  assert.equal(manual.code, 0, manual.stdout + manual.stderr);
  assert.match(manual.stdout, /without rebuilding/);
  JSON.parse(await readFile(path.join(context.site, '.generated/deploy-env.json'), 'utf8'));
});

test('A Workers build refuses to upload when origin/main does not contain the sealed release', async t => {
  const context = await fixture(t);
  assert.equal((await context.run('verify-release.mjs')).code, 0);
  const bare = path.join(context.directory, 'origin.git');
  const other = path.join(context.directory, 'other');
  await execute('git', ['init', '--bare', '--quiet', '--initial-branch=main', bare]);
  await execute('git', ['init', '--quiet', '--initial-branch=main', other]);
  await writeFile(path.join(other, 'other.txt'), 'unrelated\n');
  await context.git(other, ['add', 'other.txt']);
  await context.git(other, ['commit', '--quiet', '-m', 'Unrelated']);
  await context.git(other, ['remote', 'add', 'origin', bare]);
  await context.git(other, ['push', '--quiet', 'origin', 'HEAD:refs/heads/main']);
  await context.git(context.site, ['remote', 'add', 'origin', bare]);
  const rejected = await context.run('deploy-verified.mjs');
  assert.equal(rejected.code, 1, rejected.stdout + rejected.stderr);
  assert.match(rejected.stderr, /Refusing to deploy sealed release [a-f0-9]{40}: origin\/main is [a-f0-9]{40}/);
  await assert.rejects(readFile(path.join(context.site, '.generated/deploy-env.json')), { code: 'ENOENT' });
  await assert.rejects(readFile(path.join(context.site, '.generated/convex-deployed')), { code: 'ENOENT' });
});
