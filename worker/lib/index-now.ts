// Private service binding called by the site Worker. No caller-supplied URL,
// body, credentials or request headers are forwarded to a third party.
const host = 'yindongliang.com';
const origin = 'https://' + host;
const digest = /^[a-f0-9]{64}$/;
const proofKey = /^[a-f0-9]{32}$/;
const encoder = new TextEncoder();
const maxBytes = 900_000;
const clock = "(CAST(strftime('%s','now') AS INTEGER)*1000 + CAST(substr(strftime('%f','now'),4,3) AS INTEGER))";
const production = "EXISTS (SELECT 1 FROM backend_environment WHERE id=1 AND stage='production')";
type AssetsFetcher = { fetch(request: Request): Promise<Response> };
type Config = Env & {
  INDEXNOW_TARGET?: string;
  INDEXNOW_RELEASE_SECRET?: string;
  SITE_ORIGIN?: string;
  ASSETS?: AssetsFetcher;
};

function response(status: number, body: string | null = null) {
  return new Response(body, { status, headers: {
    'content-type':'text/plain; charset=utf-8', 'cache-control':'no-store', 'x-robots-tag':'noindex',
  } });
}

async function authorize(request: Request, secret?: string) {
  const signed = request.headers.get('x-indexnow-release') ?? '';
  const signature = request.headers.get('x-indexnow-signature') ?? '';
  if (!secret || !digest.test(secret) || !digest.test(signature) ||
      !/^[0-9]{13}:[a-f0-9]{64}:[a-f0-9]{64}$/.test(signed)) return null;
  const [time, marker, pages] = signed.split(':');
  if (Math.abs(Date.now() - Number(time)) > 60_000) return null;
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret),
    { name:'HMAC', hash:'SHA-256' }, false, ['verify']);
  const bytes = Uint8Array.from(signature.match(/../g)!, pair=>parseInt(pair,16));
  if (!await crypto.subtle.verify('HMAC', key, bytes, encoder.encode(signed))) return null;
  return { marker, pages };
}

// Retain the source ordering: removals and edits in baseline order followed
// by additions in release order. Both snapshots must be valid in full.
function parsePages(text: string) {
  if (encoder.encode(text).length > maxBytes) throw Error('CHECKPOINT_SIZE');
  const rows: unknown = JSON.parse(text);
  if (!Array.isArray(rows) || !rows.length) throw Error('MISSING_PAGES');
  const result = new Map<string,string>();
  for (const pair of rows) {
    if (!Array.isArray(pair) || pair.length!==2) throw Error('INVALID_ENTRY');
    const [path, hash] = pair;
    if (typeof path!=='string' || !path.startsWith('/') || !path.endsWith('/') || /[?#]/.test(path) ||
        new URL(path,origin).href!==origin+path || result.has(path) || typeof hash!=='string' || !digest.test(hash))
      throw Error('INVALID_PAGE');
    result.set(path,hash);
  }
  return result;
}

async function readResponse(result: Response, limit: number) {
  if (result.status!==200 || !result.body || Number(result.headers.get('content-length'))>limit) {
    await result.body?.cancel();
    throw Error('UNAVAILABLE');
  }
  const bytes = new Uint8Array(limit);
  const reader = result.body.getReader();
  let n = 0;
  try {
    for (;;) {
      const {value,done} = await reader.read();
      if (done) return bytes.subarray(0,n);
      if (value.length>limit-n) {
        await reader.cancel();
        throw Error('TOO_LARGE');
      }
      bytes.set(value,n);
      n+=value.length;
    }
  } finally { reader.releaseLock(); }
}

async function read(url: string, limit: number) {
  // The pinned compatibility date supports manual redirects. Reject all 3xx.
  return readResponse(await fetch(url, { redirect:'manual', signal:AbortSignal.timeout(12_000) }), limit);
}

async function readAsset(assets: AssetsFetcher, pathname: string, limit: number) {
  return readResponse(await assets.fetch(new Request(origin+pathname, { method:'GET', redirect:'manual' })), limit);
}

async function assertAssetUnshadowed(assets: AssetsFetcher, pathname: string) {
  const probe = await assets.fetch(new Request(origin+pathname, { method:'GET', redirect:'manual' }));
  await probe.body?.cancel();
  if (probe.status!==404) throw Error('SHADOWED_BY_ASSET');
}

async function sealed(name: 'blog-release.json'|'indexnow-pages.json', expected: string, assets?: AssetsFetcher) {
  const limit = name==='blog-release.json' ? 8192 : maxBytes;
  const bytes = assets
    ? await readAsset(assets, '/'+name, limit)
    : await read(origin+'/'+name+'?verify='+crypto.randomUUID(), limit);
  const sum = new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
  if (Array.from(sum,b=>b.toString(16).padStart(2,'0')).join('')!==expected) throw Error('RELEASE_CHANGED');
  return new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);
}

async function publish(db: D1Database, marker: string, pages: string, assets?: AssetsFetcher) {
  // Never bootstrap from a first deployment. We need the original host proof
  // and checkpoint to avoid losing deletions made during migration.
  const row = await db.withSession('first-primary').prepare(
    `SELECT key,expires>${clock} AS busy FROM index_now WHERE host=? AND ${production}`
  ).bind(host).first<{key:string;busy:number}>();
  if (!row || !proofKey.test(row.key)) return response(503);
  if (row.busy) return response(409);
  const current = async () => {
    const release = JSON.parse(await sealed('blog-release.json',marker,assets));
    if (release?.environment!=='production' || release.backend!=='cloudflare' || release.version!==1 ||
        release.routeHistoryVersion!==1 || !/^[0-9a-f]{40}$/.test(release.siteCommit) ||
        !/^[0-9a-f]{40}$/.test(release.contentCommit) || !digest.test(release.corpusHash))
      throw Error('WRONG_RELEASE');
  };
  const snapshot = await sealed('indexnow-pages.json',pages,assets);
  const after = parsePages(snapshot);
  await current();
  // Use D1's own clock for all lease decisions. RETURNING gives the exact
  // checkpoint claimed even if another writer finished during the read.
  const lease = crypto.randomUUID();
  const claim = await db.prepare(`UPDATE index_now SET lease=?,expires=${clock}+120000
    WHERE host=? AND key=? AND expires<=${clock} AND ${production}
    RETURNING snapshot`).bind(lease,host,row.key).first<{snapshot:string}>();
  if (!claim) return response(409);
  const locked = `host=? AND key=? AND lease=? AND expires>${clock} AND ${production}`;
  const binding = [host,row.key,lease];
  let status = 'checkpoint-invalid';
  let count = 0;
  let accepted = false;
  try {
    const before = parsePages(claim.snapshot);
    const paths = new Set([...before.keys(),...after.keys()]);
    const urlList = [...paths].filter(p=>before.get(p)!==after.get(p)).map(p=>origin+p);
    count = urlList.length;
    status = 'batch-too-large';
    if (count>10_000) throw Error();
    status = 'verification-failed';
    const keyPath = '/indexnow-'+row.key+'.txt';
    const keyLocation = origin+keyPath;
    if (assets) {
      // Single-Worker mode avoids same-zone loopback fetch. Confirm neither the
      // proof route nor the release hook is shadowed by a static asset, and
      // re-read the key directly from D1 before submitting.
      await assertAssetUnshadowed(assets, keyPath);
      await assertAssetUnshadowed(assets, '/indexnow/release');
      const liveProof = await db.withSession('first-primary').prepare(
        `SELECT key FROM index_now WHERE host=? AND key=? AND ${production}`
      ).bind(host,row.key).first<{key:string}>();
      if (liveProof?.key!==row.key) throw Error();
    } else {
      const proof = await read(keyLocation,32);
      if (new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(proof)!==row.key) throw Error();
    }
    status = 'release-changed';
    await sealed('indexnow-pages.json',pages,assets);
    await current();
    if (count) {
      // Leave time for the entire outbound operation. A resumed old request
      // cannot start a second delivery under someone else's lease.
      const valid = await db.withSession('first-primary').prepare(
        `SELECT 1 FROM index_now WHERE ${locked} AND expires>${clock}+12000`).bind(...binding).first();
      if (!valid) {
        status = 'lease-expired';
        throw Error();
      }
      status = 'submission-failed';
      const result = await fetch('https://api.indexnow.org/indexnow',{
        method:'POST', redirect:'manual', signal:AbortSignal.timeout(12_000),
        headers:{'content-type':'application/json; charset=utf-8'},
        body:JSON.stringify({host,key:row.key,keyLocation,urlList}),
      });
      await result.body?.cancel();
      status = 'HTTP '+result.status;
      if (result.status!==200 && result.status!==202) throw Error();
      status = 'release-changed';
      await current();
      status = result.status===202 ? 'HTTP 202 (key validation pending)' : 'HTTP 200';
    } else status = 'unchanged';
    accepted = true;
  } catch {
    // Store only the fixed phase or HTTP code, never an exception or body.
  }
  const finished = await db.prepare(`UPDATE index_now SET lease='',expires=0,status=?,count=?,
    updated_at=${clock},snapshot=coalesce(?,snapshot) WHERE ${locked}`)
    .bind(status,count,accepted && count ? snapshot : null,...binding).run();
  if (finished.meta.changes!==1) return response(409);
  return accepted
    ? response(200,'IndexNow: '+status+', '+count+' changed URLs, '+after.size+' public pages')
    : response(502);
}

export async function indexNowRequest(request: Request, env: Config): Promise<Response> {
  const url = new URL(request.url);
  if (env.APP_ENV!=='production' || env.INDEXNOW_TARGET!=='cloudflare' ||
      env.SIDE_EFFECTS_ENABLED!=='true' || env.SITE_ORIGIN!==origin ||
      url.origin!==origin || url.search || url.hash || request.headers.has('upgrade')) return response(404);
  try {
    const proof = /^\/indexnow-([a-f0-9]{32})\.txt$/.exec(url.pathname);
    if (proof && (request.method==='GET' || request.method==='HEAD')) {
      const found = await env.DB.withSession('first-primary').prepare(
        `SELECT 1 FROM index_now WHERE host=? AND key=? AND ${production}`).bind(host,proof[1]).first();
      return found ? response(200,request.method==='GET'?proof[1]:null) : response(404);
    }
    if (url.pathname!=='/indexnow/release' || request.method!=='POST') return response(404);
    const release = await authorize(request,env.INDEXNOW_RELEASE_SECRET);
    if (!release) return response(403);
    // HTTP ingress can expose an empty stream with Content-Length: 0,
    // whereas a bodyless service binding Request can have a null body.
    const length = request.headers.get('content-length');
    if (length!==null && length!=='0') return response(403);
    if (request.body) {
      if (length!=='0') return response(403);
      const reader = request.body.getReader();
      try {
        if (!(await reader.read()).done) return response(403);
      } finally { reader.releaseLock(); }
    }
    return await publish(env.DB,release.marker,release.pages,env.ASSETS);
  } catch { return response(503); }
}
