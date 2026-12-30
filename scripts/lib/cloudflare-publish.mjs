import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {previewAliasFromBranch} from '../ci-branch.mjs';
import {releaseInputs,assetHashes} from '../release-manifest.mjs';
import {assertReleaseInstall} from '../setup-cloudflare.mjs';

const site='https://yindongliang.com';
const wrangler='node_modules/wrangler/bin/wrangler.js';

// Use only the selected stage's credentials. In particular a versions upload
// must not inherit the main Worker, its account token, secrets or AI binding.
export function deploymentPlan(config,manifest,env,branch) {
  const {reader,environment:stage}=manifest;
  const preview=stage==='preview';
  assert.ok(reader.backend==='cloudflare' && (preview||stage==='production'));
  assert.ok(branch && (preview ? branch!=='main' && branch===manifest.branch : branch==='main'),
    'Branch and sealed site environment must match');
  assert.ok(config.name==='tcitry-blog' && config.main==='worker/index.ts');
  const name=preview ? config.name+'-preview' : config.name;
  const prefix=preview?'PREVIEW_':'';
  const worker=env[prefix+'BLOG_BACKEND_WORKER'];
  const databaseId=env[prefix+'BLOG_BACKEND_D1_ID'];
  const account=env[prefix+'CLOUDFLARE_ACCOUNT_ID'];
  const token=env[prefix+'CLOUDFLARE_API_TOKEN'];
  assert.ok(/^[a-z][a-z0-9-]{1,49}$/.test(worker??'') && worker.endsWith('-'+stage)
    && !worker.startsWith('blog-backend-local-') && worker!==name, 'Wrong backend Worker for this release');
  assert.ok(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(databaseId??'')
    && !/^00000000-0000-/.test(databaseId), 'Set a dedicated D1 database ID');
  assert.ok(/^[a-f0-9]{32}$/.test(account??'') && (preview||account===config.account_id)
    && typeof token==='string' && token && !/\s/.test(token),'Missing or incorrect Cloudflare deployment credentials');
  const alias=preview ? previewAliasFromBranch(branch,name) : null;
  const subdomain=env.PREVIEW_WORKERS_SUBDOMAIN;
  if(preview) {
    assert.ok(/^[a-z0-9][a-z0-9-]{0,62}$/.test(subdomain??'') && subdomain,'Set the preview workers.dev subdomain');
    assert.ok(token!==env.CLOUDFLARE_API_TOKEN && (!env.AI_SEARCH_PUBLIC_URL ||
      new URL(reader.aiSearchUrl).origin!==new URL(env.AI_SEARCH_PUBLIC_URL).origin),
      'Use a dedicated preview API token and search endpoint');
    assert.ok(reader.clerkPublishableKey.startsWith('pk_test_') && databaseId!==env.BLOG_BACKEND_D1_ID,
      'Preview cannot share production data or authentication');
  } else {
    assert.ok(reader.clerkPublishableKey.startsWith('pk_live_') && /^[a-f0-9]{64}$/.test(env.INDEXNOW_RELEASE_SECRET??''),
      'Set the production reader key and IndexNow signing secret before publishing');
    assert.ok(config.routes.length===1 && config.routes[0].pattern===new URL(site).hostname &&
      config.routes[0].custom_domain===true, 'Unexpected production routes');
  }
  const origin=preview?'https://'+alias+'-'+name+'.'+subdomain+'.workers.dev':site;
  const target={stage,worker,databaseId,origin,issuer:reader.clerkIssuerDomain,aiSearchUrl:reader.aiSearchUrl};
  const generated={
    name,account_id:account,main:'../worker/index.ts',compatibility_date:config.compatibility_date,
    workers_dev:preview,preview_urls:preview,routes:preview?[]:config.routes,
    observability:config.observability,
    ...(preview?{}:{ai_search:config.ai_search}),
    vars:{BLOG_BACKEND:'cloudflare',BLOG_STAGE:stage,BLOG_SITE_ORIGIN:origin,
      PUBLIC_CLERK_PUBLISHABLE_KEY:reader.clerkPublishableKey},
    services:[{binding:'BACKEND',service:worker}],
    assets:{...config.assets,directory:'../dist',run_worker_first:[...config.assets.run_worker_first,'/indexnow/release']},
  };
  const child=Object.fromEntries(Object.entries(env).filter(([key])=>
    /^(PATH|HOME|TMPDIR|LANG|CI|HTTPS?_PROXY|NO_PROXY|NODE_EXTRA_CA_CERTS|NODE_USE_ENV_PROXY|SSL_CERT_FILE)$/.test(key)));
  Object.assign(child,{CLOUDFLARE_ACCOUNT_ID:account,CLOUDFLARE_API_TOKEN:token,
    CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV:'false',WRANGLER_SEND_METRICS:'false',BLOG_BACKEND:'cloudflare'});
  const configPath='.generated/wrangler-site-'+stage+'.json';
  const args=[wrangler,...(preview?['versions','upload','--preview-alias',alias]:['deploy']),'--config',configPath];
  return {target,generated,child,configPath,args};
}

export async function prepareSite(root,manifest,env,branch) {
  await assertReleaseInstall(root);
  const plan=deploymentPlan(JSON.parse(await readFile(join(root,'wrangler.jsonc'),'utf8')),manifest,env,branch);
  const {assertCloudflareTarget}=await import('./cloudflare-target.mjs');
  await assertCloudflareTarget(plan.target,plan.child);
  return plan;
}

export async function uploadSite(root,plan,run) {
  // The config is derived only from the checked revision, never discovered
  // from an ambient .env or a default Wrangler environment.
  await writeFile(join(root,plan.configPath),JSON.stringify(plan.generated),{flag:'wx',mode:0o600});
  try {
    await run('Uploading the sealed '+plan.target.stage+' Worker',plan.args,plan.child,true);
  } finally {
    const {unlink}=await import('node:fs/promises');
    await unlink(join(root,plan.configPath));
  }
}

export async function assertPreviewSeal(root,manifest) {
  assert.ok(manifest.version===1 && manifest.environment==='preview' && /^[0-9a-f]{40}$/.test(manifest.contentCommit));
  const inputs=await releaseInputs(root);
  for(const key of Object.keys(inputs)) assert.equal(inputs[key],manifest[key],'Preview checkout changed after verification');
  const reader=JSON.parse(await readFile(join(root,'.generated/reader-build.json'),'utf8'));
  assert.deepEqual(reader,manifest.reader,'Preview reader changed after verification');
  assert.deepEqual(await assetHashes(join(root,'dist')),manifest.assets,'Preview assets changed after verification');
}

// Public metadata only. Re-check both the release and the exact reference
// bytes immediately before updating the private lookup used by Agents.
export async function syncReferences(root,manifest,plan,run) {
  const {assertCorpusRelease}=await import('./ai-search-corpus.mjs');
  const {assertPublishedCorpus}=await import('./ai-search-published.mjs');
  assert.equal(plan.target.stage,'production');
  const corpus=await assertCorpusRelease(root,manifest);
  assert.deepEqual(corpus.seal,manifest.aiSearch,'References differ from the verified release');
  await assertPublishedCorpus(corpus.manifest);
  await run('Publishing verified citation metadata',[wrangler,'r2','object','put',
    plan.target.worker+'-references/references.json','--remote','--file','.generated/ai-search/references.json',
    '--content-type','application/json'],plan.child,true);
  await assertPublishedCorpus(corpus.manifest);
}
