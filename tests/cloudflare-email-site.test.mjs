import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {siteOrigin} from '../src/lib/public-url.mjs';

// Bundle the real site entry, including the one-click parser. Only replace
// generated redirect maps. The Worker runs with a local fetch stub even for
// the original writer, with no access to the host's network implementation.
const root = new URL('../', import.meta.url);
const {outputFiles} = await build({
  absWorkingDir:fileURLToPath(root), entryPoints:['worker/index.ts'], bundle:true, write:false,
  platform:'browser', format:'iife', globalName:'entry',
  plugins:[{name:'empty-route-maps', setup(builder) {
    builder.onResolve({filter:/^\.\.\/dist\/route-(?:redirects|retirements)\.json$/}, args =>
      ({path:args.path,namespace:'fixture'}));
    builder.onLoad({filter:/.*/,namespace:'fixture'}, () => ({loader:'json',contents:'{}'}));
  }}],
});
const paths = ['/email/unsubscribe','/email/unsubscribe/'];
const old = 'https://fixture.convex.cloud';
const preview = 'https://preview.invalid';
const token = 'ab'.repeat(24);
const categoryQuery = '?token='+token+'&category=commentReply';
const form = 'List-Unsubscribe=One-Click';
const type = 'application/x-www-form-urlencoded';
const sensitive = {cookie:'reader-cookie',authorization:'Bearer synthetic',referer:'https://example.invalid/?private',
  'user-agent':'fixture-crawler','cf-connecting-ip':'192.0.2.1'};
const post = (body=form, mime=type) => ({
  method:'POST', body, headers:{...sensitive,...(mime && {'content-type':mime})},
});

function fixture({bound=false,source=old,reply=()=>new Response(null,{status:204})}={}) {
  const calls = [], assets = [], background = [], deadlines = [];
  async function forward(via,request) {
    calls.push({via,request});
    return reply(request);
  }
  const env = {
    A7S_SECRET_KEY:'synthetic', PUBLIC_CONVEX_URL:source,
    ASSETS:{async fetch(request) {
      assets.push(request);
      return new Response(request.method==='HEAD'?null:'private page', {headers:{
        'content-type':'text/html', 'cache-control':'public', 'referrer-policy':'origin',
      }});
    }},
    ...(bound && {EMAIL_BACKEND:{fetch:request=>forward('service',request)}}),
  };
  const worker = runInNewContext(outputFiles[0].text+';entry.default',{
    Request,Response,Headers,URL,URLSearchParams,TextDecoder,Uint8Array,
    AbortSignal:{timeout(ms) {deadlines.push(ms); return AbortSignal.timeout(ms);}},
    fetch:(url,init)=>forward('legacy',new Request(url,init)),
  });
  const request = (path,init,origin=siteOrigin) =>
    worker.fetch(new Request(origin+path,init),env,{waitUntil(work){background.push(work);}});
  return {request,calls,assets,background,deadlines,env};
}

function privacy(response,bound=false) {
  const h = response.headers;
  assert.equal(h.get('referrer-policy'),'no-referrer');
  assert.equal(h.get('x-content-type-options'),'nosniff');
  assert.equal(h.get('x-robots-tag'),'noindex, nofollow');
  assert.match(h.get('cache-control'),/private.*no-store/);
  assert.equal(h.get('location'),null);
  assert.equal(h.get('set-cookie'),null);
  assert.doesNotMatch(JSON.stringify([...h]),new RegExp(token+'|reader-cookie|Bearer synthetic'));
  const csp = h.get('content-security-policy');
  assert.match(csp,/script-src 'self' 'unsafe-inline';/);
  assert.match(csp,/frame-ancestors 'none'/);
  assert.match(csp,/form-action 'none'/);
  assert.equal(csp.split('; ').find(rule=>rule.startsWith('connect-src')),
    "connect-src 'self'"+(bound?'':" https://fixture.convex.cloud wss://fixture.convex.cloud"));
}

test('both email paths enter the Worker before assets, and logs redact query strings', () => {
  const config = JSON.parse(readFileSync(new URL('wrangler.jsonc',root),'utf8'));
  for (const path of paths) assert.ok(config.assets.run_worker_first.includes(path));
  assert.equal(config.observability.redact_query_string,true);
});

test('GET and HEAD including scanners and rewritten crawlers only fetch a clean private page',async () => {
  for (const bound of [false,true]) {
    const {request,calls,assets,background} = fixture({bound});
    for (const path of paths) for (const method of ['GET','HEAD']) {
      for (const [origin,prefix] of [[siteOrigin,''],[siteOrigin,'/_a7s'],[preview,'']]) {
        const result = await request(prefix+path+categoryQuery,{method,headers:sensitive},origin);
        assert.equal(result.status,200);
        privacy(result,bound);
        assert.equal(await result.text(),method==='HEAD'?'':'private page');
        const asset = assets.at(-1);
        assert.equal(asset.url,origin+'/email/unsubscribe/');
        assert.equal(asset.method,method);
        assert.equal(asset.redirect,'manual');
        assert.deepEqual([...asset.headers],[]);
      }
    }
    assert.equal(assets.length,12);
    assert.deepEqual(calls,[]);
    assert.deepEqual(background,[]);
  }
});

test('legacy all and category one-click forms relay once per POST, without redirects, credentials or a query',async () => {
  for (const bound of [false,true]) {
    const {request,calls,assets,deadlines,background} = fixture({bound});
    for (const path of paths) for (const category of [null,'commentReply','likes','newComment','newsletter']) {
      const query = '?token='+token+(category?'&category='+category:'');
      const multipart = new FormData();
      multipart.append('List-Unsubscribe','One-Click');
      for (const init of [post(),post(multipart,null)]) {
        const count = calls.length;
        const result = await request(path+query,init);
        assert.equal(result.status,204);
        assert.equal(await result.text(),'');
        privacy(result,bound);
        assert.equal(calls.length,count+1);
        const {via,request:forwarded} = calls.at(-1);
        assert.equal(via,bound?'service':'legacy');
        assert.equal(forwarded.method,'POST');
        assert.equal(forwarded.url,bound?siteOrigin+'/api/v1/email/one-click':'https://fixture.convex.site/email/unsubscribe');
        assert.equal(forwarded.redirect,'manual');
        assert.deepEqual([...forwarded.headers],[['content-type','application/json']]);
        assert.deepEqual(await forwarded.json(),{token,category});
      }
    }
    assert.ok(deadlines.length===calls.length && deadlines.every(ms=>ms>0 && ms<=10_000));
    assert.deepEqual(assets,[]);
    assert.deepEqual(background,[]);
  }
});

test('staging the frozen inbox only exposes the platform relay before switching the browser',async () => {
  const {request,calls,env}=fixture({bound:true});
  env.EMAIL_RELAY_ONLY='true';
  const api='/api/v1/email/';
  privacy(await request(paths[0]+categoryQuery));
  assert.equal((await request(paths[1]+categoryQuery,post())).status,204);
  assert.equal((await request(api+'one-click',post())).status,204);
  assert.equal((await request(api+'updateByToken',post())).status,404);
  assert.deepEqual(calls.map(c=>c.via),['legacy','service']);
  delete env.EMAIL_RELAY_ONLY;
  assert.equal((await request(api+'updateByToken',post())).status,204);
  assert.equal((await request(paths[1]+categoryQuery,post())).status,204);
  assert.deepEqual(calls.slice(2).map(c=>c.via),['service','service']);
});

test('malformed one-click bodies and ambiguous query fields cannot become an all-category action',async () => {
  const {request,calls,assets} = fixture();
  const path = paths[0];
  const query = '?token='+token;
  for (const invalid of ['', '?token=', '?category=likes','?token=%00','?token=%FF','?token=%20a',
    '?token='+'a'.repeat(129),query+'&token='+token,query+'&category=',query+'&category=other',
    query+'&category=likes&category=likes',query+'&all=true']) {
    assert.equal((await request(path+invalid,post())).status,400);
  }
  for (const init of [post(''),post(null),post('x='+form),post(form+'&'+form),post(form+'&other=1'),
    post('List-Unsubscribe=Other'),post(form,'text/plain'),post(JSON.stringify({token,category:null}),'application/json'),
    post(form,'multipart/form-data'),post(form+'x'.repeat(4096)),
    {...post(),headers:{'content-type':type,'content-encoding':'gzip'}},
    {...post(),headers:{'content-type':type,'content-length':'4097'}}]) {
    const result = await request(path+query,init);
    assert.equal(result.status,400);
    privacy(result);
  }
  for (const method of ['DELETE','PUT','PATCH','OPTIONS']) {
    assert.equal((await request(path+query,{method})).status,405);
  }
  assert.deepEqual(calls,[]);
  assert.deepEqual(assets,[]);
});

test('preview, crawler rewrites and an unverified legacy target cannot forward an unsubscribe',async () => {
  for (const bound of [false,true]) {
    const {request,calls,assets,background} = fixture({bound});
    for (const path of paths) {
      assert.equal((await request(path+categoryQuery,post(),preview)).status,404);
      assert.equal((await request('/_a7s'+path+categoryQuery,post())).status,404);
    }
    assert.equal((await request('/api/v1/email/one-click',post(),preview)).status,404);
    assert.deepEqual(calls,[]);
    assert.deepEqual(assets,[]);
    assert.deepEqual(background,[]);
  }
  for (const source of ['',old+'/',old+'.invalid',old+'/path','http://fixture.convex.cloud']) {
    const {request,calls} = fixture({source});
    assert.equal((await request(paths[0]+categoryQuery,post())).status,503);
    assert.deepEqual(calls,[]);
  }
});

test('timeout, redirects and ambiguous upstream responses never switch writers or report success',async () => {
  for (const bound of [false,true]) {
    for (const [status,expected] of [[302,503],[307,503],[404,404],[200,503],[500,503],['timeout',503]]) {
      const {request,calls} = fixture({bound,reply:()=>{
        if (status==='timeout') throw new DOMException('synthetic','TimeoutError');
        return new Response('private error',{status,headers:{location:'https://example.invalid/', 'set-cookie':'private'}});
      }});
      const response = await request(paths[1]+categoryQuery,post());
      assert.equal(response.status,expected);
      assert.equal(await response.text(),'');
      privacy(response,bound);
      assert.deepEqual(calls.map(call=>call.via),[bound?'service':'legacy']);
    }
  }
  const {request,env,calls} = fixture();
  env.ASSETS.fetch = async () => Response.redirect('https://example.invalid/',302);
  const response = await request(paths[0]+categoryQuery);
  assert.equal(response.status,503);
  privacy(response);
  assert.deepEqual(calls,[]);
});
