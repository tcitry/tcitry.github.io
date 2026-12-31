import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { execFile } from 'node:child_process';
import { readFile, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { assertSealedRelease, assetHashes } from './release-manifest.mjs';
import { PRODUCTION_CONVEX_URL, assertClerkIssuer, assertConvexSearchURL, assertProductionDeployKey, loadReaderEnvironment, readProductionReaderConfig, withoutReaderSecrets } from './reader-config.mjs';
import { assertProductionWorkersBranch } from './ci-branch.mjs';
import { publishedReleaseSupersedes, resolveWorkersProductionDeploy } from './production-release-guard.mjs';
import { assertPublishedHistoryRetained } from './route-lifecycle.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const execute = promisify(execFile);
const convex = ['node_modules/convex/bin/main.js'];
const convexEnvFile = path.join(root, '.generated/convex-release.env');

class SupersededRelease extends Error {}

async function assertCurrentProductionRelease(siteCommit) {
  const decision = await resolveWorkersProductionDeploy({ root, ourCommit: siteCommit });
  if (decision.action === 'skip') throw new SupersededRelease(decision.message);
  if (decision.action === 'fail') assert.fail(decision.message);
}

try {
  assertProductionWorkersBranch();
  if (process.env.BLOG_PUBLISH_FROZEN==='1') throw new SupersededRelease('Publication frozen. Rebuild the latest main after resuming.');
  assert.ok(!process.env.BLOG_PUBLISH_FROZEN || process.env.BLOG_PUBLISH_FROZEN==='0','Invalid publication freeze setting');
  const manifest = JSON.parse(await readFile(path.join(root, '.generated/release.json'), 'utf8'));
  const assets = await assertSealedRelease(root, manifest);
  const configured = loadReaderEnvironment(root);
  const reader = readProductionReaderConfig(configured);
  assert.deepEqual(reader, manifest.reader, 'Reader configuration changed after production verification.');
  const cloudflare=reader.backend==='cloudflare';
  if (!cloudflare && reader.convexUrl === PRODUCTION_CONVEX_URL) {
    throw new SupersededRelease('Production Convex deployment hushed-mallard-700 is permanently sealed after Cloudflare cutover. Set BLOG_BACKEND=cloudflare in Workers Builds and redeploy.');
  }
  if (!cloudflare) assertProductionDeployKey(configured, reader);
  else assert.ok(manifest.aiSearch,'A Cloudflare release must include a sealed corpus');
  // Two main builds can overlap. Uploading the older sealed Worker replaces the
  // newer release and makes its Pagefind check compare against the wrong index.
  await assertCurrentProductionRelease(manifest.siteCommit);
  await assertPublishedHistoryRetained(root, assets);
  const publisher=cloudflare ? await import('./lib/cloudflare-publish.mjs') : null;
  const plan=publisher ? await publisher.prepareSite(root,manifest,process.env,'main') : null;
  const env = plan ? plan.child : withoutReaderSecrets(configured);
  await rm(path.join(root, '.generated/deployment.json'), { force: true });
  for (const name of ['BLOG_READ_TOKEN', 'BLOG_CONTENT_REPOSITORY', 'BLOG_CONTENT_COMMIT', 'HEROUI_AUTH_TOKEN', 'GITHUB_TOKEN', 'GH_TOKEN']) delete env[name];
  const convexEnv = cloudflare ? {} : { ...env, CONVEX_DEPLOY_KEY: configured.CONVEX_DEPLOY_KEY };
  for (const name of Object.keys(convexEnv)) {
    if (/^(?:CLOUDFLARE_|CF_)/.test(name) || /^(?:SENTRY_AUTH_TOKEN|GH_ENTERPRISE_TOKEN|GITHUB_ENTERPRISE_TOKEN|GIT_CONFIG_PARAMETERS|GIT_CONFIG_COUNT)$/.test(name)) delete convexEnv[name];
  }
  // Capture output before printing so even a CLI failure cannot echo credentials.
  const secretValues = Object.entries(configured).filter(([name, value]) => value && /(?:TOKEN|SECRET|PASSWORD|DEPLOY_KEY|ADMIN_KEY)/.test(name))
    .flatMap(([, value]) => [value, encodeURIComponent(value)]);
  const redact = value => secretValues.reduce((output, secret) => output.replaceAll(secret, '[redacted]'), String(value ?? ''));
  async function run(label, args, commandEnv, quiet = false) {
    console.log(label);
    try {
      const result = await execute(process.execPath, args, { cwd: root, env: commandEnv, maxBuffer: 32 * 1024 * 1024 });
      if (!quiet) {
        process.stdout.write(redact(result.stdout));
        process.stderr.write(redact(result.stderr));
      }
      return result.stdout;
    } catch (error) {
      if (cloudflare && quiet) {
        const failure=new Error(label+' failed');
        failure.name='DeployStepError';
        throw failure;
      }
      // Quiet only hides successful env-get values. Failures must still show
      // redacted CLI output, or Workers Builds cannot diagnose the step.
      const stdout = redact(error.stdout);
      const stderr = redact(error.stderr);
      process.stdout.write(stdout);
      process.stderr.write(stderr);
      const snippet = quiet ? [stdout, stderr].map(part => part.trim()).filter(Boolean).join('\n') : '';
      const failure = new Error(snippet ? `${label} failed\n${snippet}` : `${label} failed`);
      failure.name = 'DeployStepError';
      throw failure;
    }
  }
  if (manifest.aiSearch) {
    assert.ok(process.env.CLOUDFLARE_ACCOUNT_ID && process.env.CLOUDFLARE_API_TOKEN,
      'Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN with deployment and AI Search permissions before publishing. Wrangler OAuth alone does not authenticate article sync.');
    // Check remote access and metadata before changing either deployed backend.
    // The sync process receives no Convex deploy key or Clerk credentials.
    await run('Checking AI Search access and the article sync plan', ['scripts/sync-ai-search.mjs', '--dry-run'], env);
  }
  if (!cloudflare) {
    // --env-file replaces CLI deployment selection rather than supplementing it.
    // Use a short-lived, ignored file containing only the validated production key
    // so the CLI cannot reload development selection or secrets from .env.local.
    await rm(convexEnvFile, { force: true });
    await writeFile(convexEnvFile, `CONVEX_DEPLOY_KEY=${configured.CONVEX_DEPLOY_KEY}\n`, { mode: 0o600, flag: 'wx' });

    const issuer = await run('Checking the production Clerk issuer in Convex',
      [...convex, 'env', 'get', 'CLERK_FRONTEND_API_URL', '--env-file', convexEnvFile], convexEnv, true);
    assertClerkIssuer(issuer.trim(), reader);
    let publicSearchEndpoint;
    try {
      const output = await run('Checking the production AI Search endpoint in Convex',
        [...convex, 'env', 'get', 'AI_SEARCH_PUBLIC_URL', '--env-file', convexEnvFile], convexEnv, true);
      // env get prints one line terminator. Preserve whitespace in the stored
      // value so malformed runtime configuration cannot pass by being trimmed.
      publicSearchEndpoint = output.replace(/\r?\n$/, '');
    } catch { /* The same explicit configuration error covers an unreadable value. */ }
    assertConvexSearchURL(publicSearchEndpoint, manifest.reader);
    await run('Deploying the verified Convex backend', [...convex, 'deploy', '--yes', '--typecheck', 'enable', '--codegen', 'disable',
      '--env-file', convexEnvFile, '--cmd', 'node scripts/verify-convex-target.mjs',
      '--cmd-url-env-var-name', 'CONVEX_DEPLOYMENT_URL'], convexEnv);
  }
  // Backend failure stops here. Also reject any local change before Worker upload.
  await assertSealedRelease(root, manifest);
  await assertCurrentProductionRelease(manifest.siteCommit);
  await assertPublishedHistoryRetained(root, assets);
  console.log(`Deploying ${Object.keys(assets).length} sealed production assets without rebuilding.`);
  // Use the installed, lockfile-pinned CLI. Never download a different Wrangler.
  if (publisher) await publisher.uploadSite(root,plan,run);
  else await run('Uploading the verified Worker assets', ['node_modules/wrangler/bin/wrangler.js', 'deploy'], env);
  assert.deepEqual(await assetHashes(path.join(root, 'dist')), assets,
    'Assets changed during upload. Check the active production version, then rebuild and redeploy from an isolated checkout.');
  console.log('Deployment finished; all sealed assets remained unchanged during upload.');
  await assertSealedRelease(root, manifest);
  if (manifest.aiSearch && plan?.topology === 'unified' && plan.routeMode === 'candidate') {
    console.log(`Candidate unified Worker uploaded to ${plan.target.worker} without modifying yindongliang.com routing or live references.`);
  } else if (manifest.aiSearch) {
    // The online release marker verifies the published revision before ingestion.
    const verificationEnv = { ...env };
    for (const name of Object.keys(verificationEnv)) {
      if (/^(?:CLOUDFLARE_|CF_)/.test(name) || /(?:TOKEN|SECRET|PASSWORD|DEPLOY_KEY|ADMIN_KEY)/.test(name)) delete verificationEnv[name];
    }
    try {
      await run('Verifying the published site', ['scripts/verify-deployment.mjs', '--env', 'production'], verificationEnv);
    } catch (error) {
      if (error?.name !== 'DeployStepError') throw error;
      const superseded = await publishedReleaseSupersedes({ root, ourCommit: manifest.siteCommit });
      if (superseded) throw new SupersededRelease(superseded.message);
      throw error;
    }
    await run('Verifying the published AI Search corpus and chat API', ['scripts/verify-ai-search-deployment.mjs'], verificationEnv);
    if (publisher) await publisher.syncReferences(root,manifest,plan,run);
    // Read the dedicated signing secret without logging CLI output, even on
    // failure. Neither this secret nor the deploy key crosses the HTTP hook.
    let step = 'signing key';
    try {
      let secret;
      if (cloudflare) secret=process.env.INDEXNOW_RELEASE_SECRET;
      else {
        const { stdout } = await execute(process.execPath, [...convex, 'env', 'get', 'INDEXNOW_RELEASE_SECRET',
          '--env-file', convexEnvFile], { cwd: root, env: convexEnv, timeout: 30_000 });
        secret = stdout.trim();
      }
      assert.ok(/^[a-f0-9]{64}$/.test(secret));
      step = 'release digests';
      const marker = assets['blog-release.json'], pages = assets['indexnow-pages.json'];
      assert.ok(marker && pages, 'Missing sealed IndexNow inputs');
      const signed = [Date.now(), marker, pages].join(':');
      const signature = createHmac('sha256', secret).update(signed).digest('hex');
      step = 'release hook';
      const endpoint = cloudflare ? 'https://yindongliang.com/indexnow/release' : reader.convexUrl.replace(/\.cloud$/, '.site') + '/indexnow/release';
      const response = await fetch(endpoint, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(75_000),
        headers: { 'x-indexnow-release': signed, 'x-indexnow-signature': signature },
      });
      step = 'release hook HTTP ' + response.status;
      assert.equal(response.status, 200);
      const result = await response.text();
      assert.ok(result.startsWith('IndexNow: '));
      if (cloudflare) assert.match(result,/^IndexNow: (?:unchanged|HTTP 200|HTTP 202 \(key validation pending\)), \d+ changed URLs, \d+ public pages$/);
      console.log(result);
    } catch {
      console.warn('WARNING: IndexNow sync incomplete (' + step + '). Check the publication checkpoint and retry after production verification.');
    }
    // Article sync is best-effort after a successful site/API verification.
    // Incomplete indexing, a newer production release, or API errors must not
    // fail Workers Builds; finish with npm run ai-search:sync:published.
    try {
      await run('Synchronizing verified published articles', ['scripts/sync-ai-search.mjs', '--apply', '--best-effort'], env);
    } catch (error) {
      if (error?.name !== 'DeployStepError') throw error;
      console.warn('WARNING: AI Search article sync did not finish. The published Worker and AI Search API checks succeeded; this does not fail the verified deploy. Site green does not mean the article corpus is fully indexed. Finish with npm run ai-search:sync:published.');
    }
  }
} catch (error) {
  if (error instanceof SupersededRelease) {
    console.log(error.message);
  } else if (error instanceof assert.AssertionError) {
    console.error(error.message.split('\n')[0]);
    process.exitCode = 1;
  } else if (error?.name === 'DeployStepError' || /^Cloudflare target preflight failed \([a-zA-Z0-9 ]+\)\.$/.test(error?.message)) {
    console.error(error.message);
    process.exitCode = 1;
  } else {
    console.error(process.env.BLOG_BACKEND==='cloudflare' ? 'Cloudflare deployment failed. Check the selected target and sealed build.' : 'Verified deployment failed. Check the Convex/Worker deployment result; the next deployment step did not run.');
    process.exitCode = 1;
  }
} finally {
  if (process.env.BLOG_BACKEND!=='cloudflare') await rm(convexEnvFile, { force: true });
}
