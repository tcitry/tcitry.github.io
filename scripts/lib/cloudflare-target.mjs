import { publicAIEndpoint } from '../../src/lib/public-ai-search-url.mjs';

const site='https://yindongliang.com';
const siteHostname=new URL(site).hostname;
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const requiredCompatDate='2026-09-07';
const requiredCompatFlags=['nodejs_compat','global_fetch_strictly_public'];
const requiredCron='*/5 * * * *';
const clock="(CAST(strftime('%s','now') AS INTEGER)*1000 + CAST(substr(strftime('%f','now'),4,3) AS INTEGER))";
// D1 query uses POST even for reads. Only fixed SELECTs leave this process.
// Never download the proof key, page list, lease owner or a private user row.
const productionQuery=`SELECT stage,
  (SELECT count(*) FROM index_now) AS total,
  EXISTS (SELECT 1 FROM index_now WHERE host='yindongliang.com'
    AND expires BETWEEN 0 AND ${clock}
    AND length(key)=32 AND key NOT GLOB '*[^a-f0-9]*'
    AND json_array_length(snapshot)>0 AND length(CAST(snapshot AS BLOB))<=900000) AS ready
  FROM backend_environment WHERE id=1 AND stage='production'`;
const previewQuery="SELECT stage FROM backend_environment WHERE id=1 AND stage='preview'";

function check(value) {
  if (!value) throw Error('INVALID_TARGET');
}

function secure(value) {
  return typeof value==='string' && value.startsWith('https://') && new URL(value).origin===value;
}

function matchesTargetOrigin(stage,configured,expected) {
  if (configured===expected) return true;
  if (stage!=='preview' || !secure(configured) || !secure(expected) || configured===site || expected===site) return false;
  const baseUrl=new URL(configured), targetUrl=new URL(expected);
  if (baseUrl.port || targetUrl.port) return false;
  const base=/^([a-z][a-z0-9-]{1,49}-preview)\.([a-z0-9][a-z0-9-]{0,62})\.workers\.dev$/.exec(baseUrl.hostname);
  if (!base) return false;
  const [,worker,subdomain]=base;
  const suffix=`-${worker}.${subdomain}.workers.dev`;
  if (!targetUrl.hostname.endsWith(suffix)) return false;
  const alias=targetUrl.hostname.slice(0,-suffix.length);
  return /^[a-z][a-z0-9-]*$/.test(alias) && alias.length+1+worker.length<=63;
}

function settings(target,bindings) {
  const {worker,databaseId,stage,issuer,origin,aiSearchUrl,topology='split'}=target;
  const unified=topology==='unified';
  check(Array.isArray(bindings));
  const map=new Map();
  const plainVars={};
  const secretNames=[];
  const resources=new Set(['d1','r2_bucket','queue','durable_object_namespace']);
  const allowed=new Set(['DB','REALTIME','CHAT','ATTACHMENTS','CHAT_REFERENCES','TASKS']);
  const forbiddenPilots=new Set(['BOOKMARK_PILOT','SOCIAL_PILOT','ATTACHMENT_PILOT']);
  for (const item of bindings) {
    check(typeof item.name==='string' && !map.has(item.name) && !/^(PUBLIC_)?CONVEX_/.test(item.name)
      && !forbiddenPilots.has(item.name));
    // Extra resource bindings could expose another stage or an offline archive.
    if (resources.has(item.type)) check(allowed.has(item.name));
    if (unified && item.type==='service') check(false);
    if (unified && (item.name==='BACKEND' || item.name==='EMAIL_BACKEND')) check(false);
    map.set(item.name,item);
    if (item.type==='plain_text' && typeof item.text==='string') plainVars[item.name]=item.text;
    if (item.type==='secret_text') secretNames.push(item.name);
  }
  const binding=(name,type)=>{
    const current=map.get(name);
    check(current?.type===type);
    return current;
  };
  const text=name=>binding(name,'plain_text').text;
  check(text('APP_ENV')===stage && matchesTargetOrigin(stage,text('SITE_ORIGIN'),origin) && text('CLERK_FRONTEND_API_URL')===issuer);
  binding('CLERK_JWT_KEY','secret_text');
  check(publicAIEndpoint(text('AI_SEARCH_PUBLIC_URL'),{allowChatPath:true})===publicAIEndpoint(aiSearchUrl));
  const production=stage==='production';
  check(text('SIDE_EFFECTS_ENABLED')===String(production));
  for (const flag of ['BACKEND_READS_ENABLED','BACKEND_WRITES_ENABLED']) {
    check(production ? text(flag)==='true' : ['true','false'].includes(text(flag)));
  }
  if (production) {
    for (const name of ['INDEXNOW_TARGET','CHAT_TARGET','EMAIL_TARGET']) check(text(name)==='cloudflare');
    binding('INDEXNOW_RELEASE_SECRET','secret_text');
    binding('EMAIL_TOKEN_KEY','secret_text');
    if (unified) {
      check(typeof text('CLERK_JWT_AUDIENCE')==='string' && text('CLERK_JWT_AUDIENCE').length>0);
      check(typeof text('CLERK_PRO_PLAN_SLUG')==='string' && text('CLERK_PRO_PLAN_SLUG').length>0);
      binding('CLOUDFLARE_API_TOKEN','secret_text');
      binding('CONSULTATION_ADMIN_TOKEN_IDENTIFIER','secret_text');
    }
  } else {
    check(text('CLOUDFLARE_EMAIL_ENABLED')==='false' && !map.has('INDEXNOW_RELEASE_SECRET') &&
      !map.has('CLOUDFLARE_EMAIL_API_TOKEN') && (!map.has('INDEXNOW_TARGET') || text('INDEXNOW_TARGET')!=='cloudflare'));
  }
  // Older Wrangler versions expose D1 as id. Reject conflicting dual fields.
  const db=binding('DB','d1');
  check((db.database_id??db.id)===databaseId && (db.id===undefined || db.id===databaseId));
  for (const [name,suffix] of [['ATTACHMENTS','attachments'],['CHAT_REFERENCES','references']]) {
    const bucket=binding(name,'r2_bucket');
    check(bucket.bucket_name===worker+'-'+suffix && !bucket.jurisdiction);
  }
  check(binding('TASKS','queue').queue_name===worker+'-tasks');
  const objects=new Map();
  for (const [name,expected] of [['CHAT','ChatSession'],['REALTIME','RealtimeRoom']]) {
    const obj=binding(name,'durable_object_namespace');
    check(obj.class_name===expected && (!obj.script_name || obj.script_name===worker) &&
      !obj.dispatch_namespace && (!obj.environment || obj.environment==='production'));
    objects.set(expected,obj.namespace_id);
  }
  return {objects,plainVars,secretNames:secretNames.sort()};
}

function checkUnifiedRuntime(result) {
  check(result.compatibility_date===requiredCompatDate);
  const flags=result.compatibility_flags;
  check(Array.isArray(flags) && requiredCompatFlags.every(flag=>flags.includes(flag)));
  const obs=result.observability;
  check(obs?.redact_query_string===true && obs?.logs?.invocation_logs===false && obs?.traces?.enabled===false);
  return {
    compatibilityDate:result.compatibility_date,
    compatibilityFlags:[...flags],
    observability:{
      redact_query_string:true,
      logs:{invocation_logs:false},
      traces:{enabled:false},
    },
  };
}

export function assertBuildsTriggerAlignment(triggers,expected) {
  check(Array.isArray(triggers) && expected && typeof expected==='object');
  const {
    branch='main',
    buildCommand,
    deployCommand,
    repository,
    expectedCount=1,
    deployHookCount,
    minDeployHooks=0,
  }=expected;
  const matching=triggers.filter(item=>(item?.branch_includes??[]).includes(branch));
  check(triggers.length===expectedCount && matching.length===expectedCount);
  for (const trigger of matching) {
    check(typeof trigger.build_command==='string' && trigger.build_command===buildCommand);
    check(typeof trigger.deploy_command==='string' && trigger.deploy_command===deployCommand);
    if (repository) check(trigger.repo_connection?.repo_name===repository || trigger.repository===repository);
  }
  if (minDeployHooks>0) check(Number.isInteger(deployHookCount) && deployHookCount>=minDeployHooks);
  return true;
}

async function checkObjects(api,worker,objects) {
  // Distinct scripts are used per stage. Resolve the classes in that script
  // even when the settings API omits a local binding's namespace_id.
  const found=new Set();
  for (let page=1;objects.size && page<=100;page++) {
    const {result,result_info:info}=await api('/workers/durable_objects/namespaces?per_page=1000&page='+page);
    check(Array.isArray(result));
    for (const row of result) {
      // As in Wrangler, ignore preview and Workers for Platforms namespaces.
      // Our preview is a separate Worker with its own regular namespaces.
      if (row.script!==worker || row.preview!==undefined || row.dispatch_namespace!==undefined ||
          !objects.has(row.class)) continue;
      const id=objects.get(row.class);
      check(row.use_sqlite===true && typeof row.id==='string' && row.id && !found.has(row.id) &&
        (id===undefined || row.id===id));
      found.add(row.id);
      objects.delete(row.class);
    }
    if (!info || info.page!==page || !(page<info.total_pages)) break;
  }
  check(!objects.size);
}

function checkQueueWorker(endpoint,worker,task) {
  // Wrangler reads script or service and writes script_name. When more than
  // one spelling is supplied, none may point to another deployment.
  const names=['script','service','script_name'].filter(key=>Object.hasOwn(endpoint,key));
  check(endpoint.type==='worker' && names.length && names.every(key=>endpoint[key]===worker));
  check((endpoint.environment===undefined || endpoint.environment==='production') &&
    (endpoint.queue_name===undefined || endpoint.queue_name===task));
}

async function checkQueues(api,worker) {
  const task=worker+'-tasks',dead=worker+'-dlq';
  async function lookup(name) {
    const {result}=await api('/queues?page=1&name='+name);
    check(Array.isArray(result) && result.length===1 && result[0].queue_name===name &&
      typeof result[0].queue_id==='string' && result[0].queue_id);
    return result[0];
  }
  const queue=await lookup(task),dlq=await lookup(dead);
  check(queue.queue_id!==dlq.queue_id);
  check((queue.settings?.delivery_paused===undefined || queue.settings.delivery_paused===false) &&
    Array.isArray(queue.producers) && queue.producers.length===1 &&
    Array.isArray(queue.consumers) && queue.consumers.length===1 &&
    (queue.producers_total_count??1)===1 && (queue.consumers_total_count??1)===1);
  const [producer]=queue.producers,[consumer]=queue.consumers;
  checkQueueWorker(producer,worker,task);
  checkQueueWorker(consumer,worker,task);
  check(consumer.dead_letter_queue===dead && consumer.settings?.max_retries===3);
  check((dlq.consumers_total_count??dlq.consumers?.length)===0 && !dlq.consumers?.length);
}

export async function assertCloudflareTarget(target,env,request=fetch) {
  let step='configuration';
  try {
    const {
      worker,databaseId,stage,origin,issuer,
      topology='split',routeMode,allowDomainTakeover=false,expectedScriptTag,
      legacySiteWorker='tcitry-blog',
    }=target;
    const unified=topology==='unified';
    check(['split','unified'].includes(topology));
    if (unified && stage==='production') check(['candidate','custom-domain'].includes(routeMode));
    if (expectedScriptTag!==undefined) check(typeof expectedScriptTag==='string' && /^[a-f0-9]{32}$/.test(expectedScriptTag));
    const {CLOUDFLARE_ACCOUNT_ID:account,CLOUDFLARE_API_TOKEN:token}=env;
    check(['production','preview'].includes(stage) && typeof worker==='string' && worker.length<=50 &&
      /^[a-z][a-z0-9]*(?:-[a-z0-9]+)+$/.test(worker) && worker.endsWith('-'+stage) &&
      typeof databaseId==='string' && uuid.test(databaseId) && !/^0{8}-0{4}-0{4}-0{4}-0{12}$/.test(databaseId));
    check(secure(origin) && secure(issuer) && (stage==='production'
      ? origin===site && !issuer.endsWith('.accounts.dev')
      : new URL(origin).hostname!==new URL(site).hostname));
    check(typeof account==='string' && /^[a-f0-9]{32}$/i.test(account) &&
      typeof token==='string' && /^[\x21-\x7e]+$/.test(token));
    async function api(path,sql) {
      const response=await request('https://api.cloudflare.com/client/v4/accounts/'+account+path,{
        headers:{authorization:'Bearer '+token,...(sql?{'content-type':'application/json'}:{})},
        method:sql?'POST':'GET',body:sql?JSON.stringify({sql}):undefined,
        redirect:'error',signal:AbortSignal.timeout(15000),
      });
      check(response.status===200 && !response.redirected);
      const data=await response.json();
      check(data?.success===true && !data.errors?.length && data.result);
      return data;
    }
    if (expectedScriptTag!==undefined) {
      step='Worker identity';
      const {result:scripts}=await api('/workers/scripts');
      check(Array.isArray(scripts));
      const matched=scripts.find(item=>item.id===worker);
      check(matched && matched.tag===expectedScriptTag);
    }
    step='Worker bindings';
    const {result}=await api('/workers/scripts/'+worker+'/settings');
    const {objects,plainVars,secretNames}=settings(target,result.bindings);
    const runtime=unified ? checkUnifiedRuntime(result) : null;
    step='D1 metadata';
    const path='/d1/database/'+databaseId;
    const {result:db}=await api(path);
    check(db.uuid===databaseId && db.name===worker+'-db');
    step='D1 stage and checkpoint';
    const {result:queries}=await api(path+'/query',stage==='production'?productionQuery:previewQuery);
    check(Array.isArray(queries) && queries.length===1 && queries[0]?.success===true &&
      Array.isArray(queries[0].results) && queries[0].results.length===1);
    const [row]=queries[0].results;
    check(row.stage===stage && (stage!=='production' || (row.total===1 && row.ready===1)));
    step='Durable Objects';
    await checkObjects(api,worker,objects);
    step='R2 privacy';
    for (const suffix of ['attachments','references']) {
      const path='/r2/buckets/'+worker+'-'+suffix+'/domains/';
      check((await api(path+'managed')).result.enabled===false);
      const {result:{domains}}=await api(path+'custom');
      check(Array.isArray(domains) && domains.every(domain=>domain.enabled===false));
    }
    step='Queues';
    await checkQueues(api,worker);
    let customDomainOwner;
    if (unified && stage==='production') {
      step='Cron triggers';
      const {result:schedules}=await api('/workers/scripts/'+worker+'/schedules');
      const crons=schedules?.schedules;
      check(Array.isArray(crons) && crons.length===1 && crons[0]?.cron===requiredCron);
      step='Custom Domain';
      const {result:domains}=await api('/workers/domains/records');
      check(Array.isArray(domains));
      const matching=domains.filter(item=>item.hostname===siteHostname);
      check(matching.length===1 && matching[0].enabled===true);
      customDomainOwner=matching[0].service;
      if (routeMode==='candidate') {
        check(customDomainOwner===legacySiteWorker && customDomainOwner!==worker);
      } else {
        check(customDomainOwner===worker || (customDomainOwner===legacySiteWorker && allowDomainTakeover===true));
      }
    }
    if (unified) {
      return {plainVars,secretNames,...runtime,...(customDomainOwner?{customDomainOwner}:{})};
    }
  } catch {
    // API diagnostics can contain credentials, binding values or network paths.
    throw Error('Cloudflare target preflight failed ('+step+').');
  }
}
