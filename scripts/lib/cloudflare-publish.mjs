import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {previewAliasFromBranch} from '../ci-branch.mjs';
import {releaseInputs,assetHashes} from '../release-manifest.mjs';
import {assertReleaseInstall} from '../setup-cloudflare.mjs';

const site='https://yindongliang.com';
const wrangler='node_modules/wrangler/bin/wrangler.js';
const unifiedCron='*/5 * * * *';
const sha256Hex=/^[a-f0-9]{64}$/;

function cleanChildEnv(env,account,token) {
  const child=Object.fromEntries(Object.entries(env).filter(([key])=>
    /^(PATH|HOME|TMPDIR|LANG|CI|HTTPS?_PROXY|NO_PROXY|NODE_EXTRA_CA_CERTS|NODE_USE_ENV_PROXY|SSL_CERT_FILE)$/.test(key)));
  return Object.assign(child,{CLOUDFLARE_ACCOUNT_ID:account,CLOUDFLARE_API_TOKEN:token,
    CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV:'false',WRANGLER_SEND_METRICS:'false',BLOG_BACKEND:'cloudflare'});
}

function buildUnifiedGenerated(config,reader,target,account,liveSettings,{preview,routeMode,strategy,subdomain}) {
  assert.ok(liveSettings && typeof liveSettings.plainVars==='object' && Array.isArray(liveSettings.secretNames),
    'Unified deployment requires verified live backend settings');
  const secrets=new Set(liveSettings.secretNames);
  const canonicalSiteOrigin=preview
    ? 'https://'+target.worker+'.'+subdomain+'.workers.dev'
    : liveSettings.plainVars.SITE_ORIGIN??target.origin;
  const vars={
    ...liveSettings.plainVars,
    SITE_ORIGIN:canonicalSiteOrigin,
    BLOG_BACKEND:'cloudflare',
    BLOG_STAGE:target.stage,
    BLOG_SITE_ORIGIN:target.origin,
    PUBLIC_CLERK_PUBLISHABLE_KEY:reader.clerkPublishableKey,
  };
  for (const key of Object.keys(vars)) {
    assert.ok(!secrets.has(key),'Refusing to emit a secret binding name in plain vars');
    assert.ok(!/^(?:PUBLIC_)?CONVEX_/.test(key),'Refusing to emit legacy Convex variables in unified Worker');
  }
  const worker=target.worker;
  const runWorkerFirst=[...new Set([...(config.assets?.run_worker_first??[]),'/indexnow/release'])];
  const observability={
    enabled:true,
    head_sampling_rate:1,
    redact_query_string:true,
    logs:{enabled:true,head_sampling_rate:1,invocation_logs:false,persist:true},
    traces:{enabled:false,persist:false},
  };
  const customDomain=target.stage==='production' && routeMode==='custom-domain';
  const workersDev=preview && strategy==='isolated-worker';
  return {
    name:worker,
    account_id:account,
    main:'../worker/unified.ts',
    compatibility_date:liveSettings.compatibilityDate??config.compatibility_date,
    compatibility_flags:['nodejs_compat','global_fetch_strictly_public'],
    workers_dev:workersDev,
    preview_urls:false,
    routes:customDomain?config.routes:[],
    observability,
    ...(preview?{}:{ai_search:config.ai_search}),
    vars,
    assets:{...config.assets,binding:'ASSETS',directory:'../dist',html_handling:'force-trailing-slash',run_worker_first:runWorkerFirst},
    d1_databases:[{binding:'DB',database_name:worker+'-db',database_id:target.databaseId,migrations_dir:'../migrations'}],
    r2_buckets:[
      {binding:'ATTACHMENTS',bucket_name:worker+'-attachments'},
      {binding:'CHAT_REFERENCES',bucket_name:worker+'-references'},
    ],
    queues:{
      producers:[{binding:'TASKS',queue:worker+'-tasks'}],
      consumers:[{queue:worker+'-tasks',dead_letter_queue:worker+'-dlq',max_retries:3}],
    },
    durable_objects:{bindings:[
      {name:'REALTIME',class_name:'RealtimeRoom'},
      {name:'CHAT',class_name:'ChatSession'},
    ]},
    migrations:[{tag:'v1',new_sqlite_classes:['RealtimeRoom','ChatSession']}],
    ...(preview?{}:{triggers:{crons:[unifiedCron]}}),
  };
}

// Use only the selected stage's credentials. In particular a versions upload
// must not inherit the main Worker, its account token, secrets or AI binding.
export function deploymentPlan(config,manifest,env,branch,liveSettings) {
  const {reader,environment:stage}=manifest;
  const preview=stage==='preview';
  assert.ok(reader.backend==='cloudflare' && (preview||stage==='production'));
  assert.ok(branch && (preview ? branch!=='main' && branch===manifest.branch : branch==='main'),
    'Branch and sealed site environment must match');
  const topology=env.BLOG_WORKER_TOPOLOGY??'split';
  assert.ok(topology==='split' || topology==='unified','Invalid BLOG_WORKER_TOPOLOGY value');
  const prefix=preview?'PREVIEW_':'';
  const worker=env[prefix+'BLOG_BACKEND_WORKER'];
  const databaseId=env[prefix+'BLOG_BACKEND_D1_ID'];
  const account=env[prefix+'CLOUDFLARE_ACCOUNT_ID'];
  const token=env[prefix+'CLOUDFLARE_API_TOKEN'];
  assert.ok(/^[a-z][a-z0-9-]{1,49}$/.test(worker??'') && worker.endsWith('-'+stage)
    && !worker.startsWith('blog-backend-local-'), 'Wrong backend Worker for this release');
  assert.ok(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(databaseId??'')
    && !/^00000000-0000-/.test(databaseId), 'Set a dedicated D1 database ID');
  assert.ok(/^[a-f0-9]{32}$/.test(account??'') && (preview||account===config.account_id)
    && typeof token==='string' && token && !/\s/.test(token),'Missing or incorrect Cloudflare deployment credentials');

  const subdomain=env.PREVIEW_WORKERS_SUBDOMAIN;
  if(preview) {
    assert.ok(/^[a-z0-9][a-z0-9-]{0,62}$/.test(subdomain??'') && subdomain,'Set the preview workers.dev subdomain');
    assert.ok(token!==env.CLOUDFLARE_API_TOKEN, 'Use a dedicated preview API token');
    assert.ok(reader.clerkPublishableKey.startsWith('pk_test_') && databaseId!==env.BLOG_BACKEND_D1_ID,
      'Preview cannot share production data or authentication');
  } else {
    assert.ok(reader.clerkPublishableKey.startsWith('pk_live_') && sha256Hex.test(env.INDEXNOW_RELEASE_SECRET??''),
      'Set the production reader key and IndexNow signing secret before publishing');
    assert.ok(config.routes.length===1 && config.routes[0].pattern===new URL(site).hostname &&
      config.routes[0].custom_domain===true, 'Unexpected production routes');
  }

  if (topology==='unified') {
    assert.ok(['worker/index.ts','worker/unified.ts'].includes(config.main),
      'Unexpected root Wrangler entry for unified deployment');
    assert.ok(config.name==='tcitry-blog' || config.name===worker,
      'Unexpected root Wrangler Worker identity for unified deployment');
    if (preview) {
      assert.ok(worker!==env.BLOG_BACKEND_WORKER,'Preview cannot target the production backend Worker');
      if (env.PREVIEW_LOCK_BRANCH) {
        assert.equal(branch,env.PREVIEW_LOCK_BRANCH,'Preview Worker is locked to another branch');
      }
    }
    const routeMode=preview ? null : (env.BLOG_UNIFIED_ROUTE_MODE??'candidate');
    if (!preview) assert.ok(routeMode==='candidate' || routeMode==='custom-domain','Invalid BLOG_UNIFIED_ROUTE_MODE value');
    const allowDomainTakeover=!preview && env.BLOG_ALLOW_DOMAIN_TAKEOVER==='1';
    const deployAction=preview ? null : (env.BLOG_UNIFIED_DEPLOY_ACTION??'deploy');
    if (!preview) {
      assert.ok(deployAction==='deploy' || deployAction==='upload-version','Invalid BLOG_UNIFIED_DEPLOY_ACTION value');
      assert.ok(deployAction!=='upload-version' || routeMode==='candidate',
        'upload-version is only allowed in candidate route mode');
    }
    const strategy=preview ? (env.PREVIEW_DEPLOY_STRATEGY??'isolated-worker') : null;
    if (preview) assert.ok(strategy==='isolated-worker' || strategy==='cloudflare-preview','Invalid PREVIEW_DEPLOY_STRATEGY value');
    const alias=preview && strategy==='cloudflare-preview' ? previewAliasFromBranch(branch,worker) : null;
    const origin=preview
      ? (strategy==='cloudflare-preview'
        ? 'https://'+alias+'-'+worker+'.'+subdomain+'.workers.dev'
        : 'https://'+worker+'.'+subdomain+'.workers.dev')
      : site;
    const expectedScriptTag=env[prefix+'BLOG_BACKEND_SCRIPT_TAG'];
    const target={
      topology:'unified',stage,worker,databaseId,origin,
      issuer:reader.clerkIssuerDomain,aiSearchUrl:reader.aiSearchUrl,
      ...(routeMode?{routeMode,allowDomainTakeover}:{}),
      ...(expectedScriptTag?{expectedScriptTag}:{}),
    };
    const child=cleanChildEnv(env,account,token);
    const configPath='.generated/wrangler-unified-'+stage+'.json';
    const args=preview
      ? (strategy==='cloudflare-preview'
        ? [wrangler,'preview','--name',alias,'--ignore-base-config','--worker-name',worker,'--config',configPath]
        : [wrangler,'deploy','--config',configPath])
      : (deployAction==='upload-version'
        ? [wrangler,'versions','upload','--message','candidate '+manifest.siteCommit.slice(0,7),'--config',configPath]
        : [wrangler,'deploy','--config',configPath]);
    const generated=liveSettings
      ? buildUnifiedGenerated(config,reader,target,account,liveSettings,{preview,routeMode,strategy,subdomain})
      : null;
    return {topology:'unified',routeMode,strategy,deployAction,target,generated,child,configPath,args};
  }

  assert.ok(config.name==='tcitry-blog' && config.main==='worker/index.ts');
  const name=preview ? config.name+'-preview' : config.name;
  assert.ok(worker!==name, 'Wrong backend Worker for this release');
  const alias=preview ? previewAliasFromBranch(branch,name) : null;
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
  const child=cleanChildEnv(env,account,token);
  const configPath='.generated/wrangler-site-'+stage+'.json';
  const args=[wrangler,...(preview?['versions','upload','--preview-alias',alias]:['deploy']),'--config',configPath];
  return {topology:'split',target,generated,child,configPath,args};
}

export async function prepareSite(root,manifest,env,branch) {
  await assertReleaseInstall(root);
  const config=JSON.parse(await readFile(join(root,'wrangler.jsonc'),'utf8'));
  const preliminary=deploymentPlan(config,manifest,env,branch);
  const {assertCloudflareTarget}=await import('./cloudflare-target.mjs');
  const liveSettings=await assertCloudflareTarget(preliminary.target,preliminary.child);
  if (preliminary.topology==='unified') {
    return deploymentPlan(config,manifest,env,branch,liveSettings);
  }
  return preliminary;
}

export async function uploadSite(root,plan,run) {
  assert.ok(plan.generated,'Deployment plan is missing its generated Wrangler configuration');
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

// Public metadata only. Upload an immutable versioned copy first so a failed
// write or newer release leaves the active references.json intact.
export async function syncReferences(root,manifest,plan,run) {
  const {assertCorpusRelease}=await import('./ai-search-corpus.mjs');
  const {assertPublishedCorpus}=await import('./ai-search-published.mjs');
  assert.equal(plan.target.stage,'production');
  const corpus=await assertCorpusRelease(root,manifest);
  assert.deepEqual(corpus.seal,manifest.aiSearch,'References differ from the verified release');
  const hash=corpus.manifest.corpusHash;
  assert.ok(sha256Hex.test(hash??''),'Missing valid corpusHash for versioned reference sync');
  const bucket=plan.target.worker+'-references';
  await assertPublishedCorpus(corpus.manifest);
  await run('Publishing versioned citation metadata',[wrangler,'r2','object','put',
    bucket+'/versions/'+hash+'.json','--remote','--file','.generated/ai-search/references.json',
    '--content-type','application/json'],plan.child,true);
  await assertPublishedCorpus(corpus.manifest);
  await run('Publishing verified citation metadata',[wrangler,'r2','object','put',
    bucket+'/references.json','--remote','--file','.generated/ai-search/references.json',
    '--content-type','application/json'],plan.child,true);
  await assertPublishedCorpus(corpus.manifest);
}
