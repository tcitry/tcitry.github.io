import { parseOneClick } from '../../src/lib/email-one-click';

type Site = {
  ASSETS: {fetch(request:Request):Promise<Response>};
  PUBLIC_CONVEX_URL?:string;
  EMAIL_BACKEND?: {fetch(request:Request):Promise<Response>};
};

function protect(response:Response, env:Site) {
  const headers = new Headers(response.headers);
  headers.set('x-robots-tag','noindex, nofollow');
  headers.set('cache-control','private, no-store, no-transform');
  headers.set('referrer-policy','no-referrer');
  headers.set('x-content-type-options','nosniff');
  const old = env.PUBLIC_CONVEX_URL && /^https:\/\/[a-z0-9-]+\.convex\.cloud$/.test(env.PUBLIC_CONVEX_URL)
    ? ' '+env.PUBLIC_CONVEX_URL+' '+env.PUBLIC_CONVEX_URL.replace('https:', 'wss:') : '';
  headers.set('content-security-policy',"default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; "+
    "base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'none'; connect-src 'self'"+(env.EMAIL_BACKEND?'':old));
  return new Response(response.body,{status:response.status,headers});
}

// Until cutover only the original writer accepts changes. A service binding
// replaces that writer. Never try a second destination on a timeout or 5xx.
export async function emailSite(request:Request, env:Site, siteOrigin:string) {
  const respond = (status:number) => protect(new Response(null,{status}),env);
  const url = new URL(request.url);
  if (request.method==='GET' || request.method==='HEAD') {
    // Both spellings load the same page. Never forward a query to assets.
    const asset = new Request(new URL('/email/unsubscribe/',url),{method:request.method,redirect:'manual'});
    const page = await env.ASSETS.fetch(asset);
    if (page.status!==200) return respond(503);
    return protect(page,env);
  }
  if (url.origin!==siteOrigin) return respond(404);
  if (request.method!=='POST') return respond(405);
  const input = await parseOneClick(request).catch(()=>null);
  if (!input) return respond(400);
  const init:RequestInit = {method:'POST',body:JSON.stringify(input),headers:{'content-type':'application/json'},
    redirect:'manual',signal:AbortSignal.timeout(8000)};
  try {
    let response:Response;
    if (env.EMAIL_BACKEND) {
      response = await env.EMAIL_BACKEND.fetch(new Request(siteOrigin+'/api/v1/email/one-click',init));
    } else {
      const source = env.PUBLIC_CONVEX_URL;
      if (!source || !/^https:\/\/[a-z0-9-]+\.convex\.cloud$/.test(source)) return respond(503);
      response = await fetch(source.replace(/\.cloud$/,'.site')+'/email/unsubscribe',init);
    }
    if (response.status===204) return respond(204);
    return respond(response.status===404 ? 404 : 503);
  } catch { return respond(503); }
}
