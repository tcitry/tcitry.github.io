import { routeRedirectResponse, routeRetirementResponse } from '../route-redirects.mjs';
import { withContext7AskLink } from '../../src/lib/context7-ask.mjs';
import { withAgentAsset } from '../../src/lib/markdown-routes.mjs';
import { siteOrigin } from '../../src/lib/public-url.mjs';
import { emailSite } from './email-site';
import { matchesSiteOrigin } from './runtime-mode';

export interface SiteRouterEnv {
  ASSETS: { fetch(request: Request): Promise<Response> };
  A7S_SECRET_KEY?: string;
  PUBLIC_CONVEX_URL?: string;
  APP_ENV?: string;
  SITE_ORIGIN?: string;
  BLOG_BACKEND?: string;
  BLOG_STAGE?: string;
  BLOG_SITE_ORIGIN?: string;
  BACKEND?: { fetch(request: Request): Promise<Response> };
  EMAIL_BACKEND?: { fetch(request: Request): Promise<Response> };
  EMAIL_RELAY_ONLY?: string;
}

export interface SiteRouterContext {
  waitUntil(task: Promise<unknown>): void;
}

export interface SiteRouterOptions<TEnv extends SiteRouterEnv, TCtx extends SiteRouterContext> {
  redirects: Record<string, string>;
  retirements: Record<string, number>;
  unified?: boolean;
  invokeBackend?: (request: Request, env: TEnv, ctx: TCtx) => Promise<Response>;
}

// https://a7s.ai/docs/server-side.md — Cloudflare Worker
const automated = /bot|crawl|spider|slurp|scrap|fetch|preview|headless|python|curl|wget|http-?client|okhttp|axios|undici|go-http|java\/|ChatGPT|OpenAI|Claude|Anthropic|Perplexity|GoogleOther|Bytespider|meta-external|Mistral|cohere|DeepSeek/i;
const asset = /\.(?:js|mjs|css|map|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|mp4|webm)$/i;
const skipPath = /^\/(?:api|email|indexnow|_astro|pagefind|search|\.env|\.git|wp-login\.php|wp-admin|xmlrpc\.php|phpmyadmin|404)(?:[/.]|$)/i;

function referrerOrigin(value: string | null) {
  if (!value) return '';
  try {
    const url = new URL(value);
    return /^https?:$/.test(url.protocol) ? url.origin : '';
  } catch {
    return '';
  }
}

function crawlerRequest(request: Request) {
  return automated.test(request.headers.get('user-agent') ?? '') ||
    /"https?:\/\/[^"]+"/i.test((request.headers.get('signature-agent') ?? '').slice(0, 256));
}

function reportCrawler(request: Request, url: URL, status: number, key: string, ctx: SiteRouterContext) {
  const ua = request.headers.get('user-agent') ?? '';
  const sa = (request.headers.get('signature-agent') ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 256);
  const ip = request.headers.get('cf-connecting-ip')?.trim();
  if (!ip || /[,\s]/.test(ip) || asset.test(url.pathname) || skipPath.test(decodeURIComponent(url.pathname))) return;

  const event = {
    t: Math.floor(Date.now() / 1000), u: url.origin + url.pathname, ua, ip,
    r: referrerOrigin(request.headers.get('referer')),
    st: status, ...(sa ? { sa } : {}),
  };
  ctx.waitUntil(fetch('https://a7s.ai/api/collect', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ events: [event] }),
    signal: AbortSignal.timeout(5000),
    redirect: 'manual',
  }).then(async result => {
    if (result.status !== 202) {
      console.warn('A7S collection status', result.status);
      return;
    }
    const { accepted, dropped } = await result.json() as { accepted: number; dropped: number };
    if (accepted !== 1 || dropped) console.warn('A7S event not accepted');
  }).catch(() => console.warn('A7S collection failed')));
}

export async function handleSiteRequest<TEnv extends SiteRouterEnv, TCtx extends SiteRouterContext>(
  request: Request,
  env: TEnv,
  ctx: TCtx,
  options: SiteRouterOptions<TEnv, TCtx>,
): Promise<Response> {
  const { redirects, retirements, unified = false, invokeBackend } = options;
  const url = new URL(request.url);
  // The zone URL rewrite runs only for crawler candidates. Restore the
  // original path before redirects, asset lookup and analytics.
  const crawlerRoute = url.pathname.startsWith('/_a7s/');
  if (crawlerRoute) {
    url.pathname = url.pathname.slice('/_a7s'.length);
    if (url.origin !== siteOrigin || (!crawlerRequest(request) && !request.headers.has('signature-agent'))
      || !['GET', 'HEAD'].includes(request.method)
      || url.pathname.startsWith('//') || url.pathname.startsWith('/_a7s/')) {
      return new Response('Not found', { status: 404, headers: { 'cache-control': 'no-store' } });
    }
    request = new Request(url, request);
  }
  const { pathname } = url;
  const missing = () => new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } });
  const unavailable = () => new Response(null, { status: 503, headers: { 'cache-control': 'no-store' } });

  if (unified) {
    // Reject direct Agent endpoints and sensitive paths under crawler rewrites.
    if (pathname.startsWith('/agents/')) return missing();
    if (crawlerRoute && (pathname.startsWith('/api/') || pathname.startsWith('/indexnow') || /^\/email\/unsubscribe(?:\/|$)/.test(pathname))) {
      return missing();
    }
    const stage = env.APP_ENV;
    const configuredOrigin = env.SITE_ORIGIN;
    const flagsConsistent = (!env.BLOG_BACKEND || env.BLOG_BACKEND === 'cloudflare')
      && (!env.BLOG_STAGE || env.BLOG_STAGE === stage)
      && (!env.BLOG_SITE_ORIGIN || matchesSiteOrigin(stage, configuredOrigin, env.BLOG_SITE_ORIGIN));
    const production = stage === 'production' && url.origin === siteOrigin;
    const preview = stage === 'preview' && url.origin !== siteOrigin;
    const dev = stage === 'dev' && url.origin !== siteOrigin;
    const allowed = flagsConsistent
      && (production || preview || dev)
      && matchesSiteOrigin(stage, configuredOrigin, url.origin)
      && !crawlerRoute;
    const crossSite = (request.headers.has('origin') && request.headers.get('origin') !== url.origin)
      || request.headers.get('sec-fetch-site') === 'cross-site';
    const isIndexNow = (pathname.startsWith('/indexnow-') && pathname !== '/indexnow-pages.json') || pathname.startsWith('/indexnow/');
    if (isIndexNow) {
      const hook = pathname === '/indexnow/release';
      if (!allowed || !production || crossSite || url.search || request.headers.has('upgrade') ||
          (hook ? request.method !== 'POST' || (request.body && request.headers.get('content-length') !== '0') :
            !/^\/indexnow-[a-f0-9]{32}\.txt$/.test(pathname) || !['GET', 'HEAD'].includes(request.method))) {
        return missing();
      }
      if (!invokeBackend) return unavailable();
      const headers = new Headers();
      if (hook && request.body) {
        // workerd can supply an empty stream for a zero-length HTTP POST.
        try { if (!(await request.body.getReader().read()).done) return missing(); }
        catch { return missing(); }
      }
      if (hook) for (const name of ['x-indexnow-release', 'x-indexnow-signature']) {
        headers.set(name, request.headers.get(name) ?? '');
      }
      return invokeBackend(new Request(url, { method: request.method, headers, redirect: 'manual' }), env, ctx).catch(unavailable);
    }
    if (pathname.startsWith('/api/v1/') || /^\/email\/unsubscribe\/?$/.test(pathname)) {
      if (!allowed || (pathname.startsWith('/api/') && crossSite)) return missing();
      if (!invokeBackend) return unavailable();
      if (!pathname.startsWith('/api/')) {
        return emailSite(request, {
          ASSETS: env.ASSETS,
          EMAIL_BACKEND: { fetch: req => invokeBackend(req, env, ctx) },
        }, url.origin);
      }
      return invokeBackend(request, env, ctx).catch(unavailable);
    }
    if (pathname.startsWith('/api/')) return missing();
  } else {
    if (env.BLOG_BACKEND === 'cloudflare') {
      const production = env.BLOG_STAGE === 'production' && url.origin === siteOrigin;
      const preview = env.BLOG_STAGE === 'preview' && url.origin !== siteOrigin;
      const allowed = (production || preview) && env.BLOG_SITE_ORIGIN === url.origin && !crawlerRoute;
      const crossSite = (request.headers.has('origin') && request.headers.get('origin') !== url.origin)
        || request.headers.get('sec-fetch-site') === 'cross-site';
      if ((pathname.startsWith('/indexnow-') && pathname !== '/indexnow-pages.json') || pathname.startsWith('/indexnow/')) {
        const hook = pathname === '/indexnow/release';
        if (!allowed || !production || crossSite || url.search || request.headers.has('upgrade') ||
            (hook ? request.method !== 'POST' || (request.body && request.headers.get('content-length') !== '0') :
              !/^\/indexnow-[a-f0-9]{32}\.txt$/.test(pathname) || !['GET', 'HEAD'].includes(request.method))) {
          return missing();
        }
        if (!env.BACKEND) return unavailable();
        const headers = new Headers();
        if (hook && request.body) {
          // workerd can supply an empty stream for a zero-length HTTP POST.
          try { if (!(await request.body.getReader().read()).done) return missing(); }
          catch { return missing(); }
        }
        if (hook) for (const name of ['x-indexnow-release', 'x-indexnow-signature']) {
          headers.set(name, request.headers.get(name) ?? '');
        }
        return env.BACKEND.fetch(new Request(url, { method: request.method, headers, redirect: 'manual' })).catch(unavailable);
      }
      if (pathname.startsWith('/api/v1/') || /^\/email\/unsubscribe\/?$/.test(pathname)) {
        if (!allowed || (pathname.startsWith('/api/') && crossSite)) return missing();
        if (!env.BACKEND) return unavailable();
        if (!pathname.startsWith('/api/')) return emailSite(request, { ASSETS: env.ASSETS, EMAIL_BACKEND: env.BACKEND }, url.origin);
        return env.BACKEND.fetch(request).catch(unavailable);
      }
    }
    // Stage the frozen inbox for the old platform before flipping the site
    // and UI. A staged binding must not activate any other preference route.
    const relayOnly = env.EMAIL_RELAY_ONLY === 'true';
    if (pathname === '/email/unsubscribe/' || pathname === '/email/unsubscribe') {
      return emailSite(request, relayOnly ? { ASSETS: env.ASSETS, PUBLIC_CONVEX_URL: env.PUBLIC_CONVEX_URL } : env, siteOrigin);
    }
    if (url.origin === siteOrigin && /^\/api\/v1\/email\/(getMine|updateMine|getByToken|updateByToken|unsubscribeByToken|one-click)$/.test(pathname)
        && (!relayOnly || pathname === '/api/v1/email/one-click')
        && env.EMAIL_BACKEND && request.method === 'POST' && !url.search) {
      return env.EMAIL_BACKEND.fetch(request);
    }
    // A single root key file proves host ownership. Never reflect an arbitrary
    // filename, forward visitor headers, or send verification requests to analytics.
    const proof = /^\/indexnow-([a-f0-9]{32})\.txt$/.exec(pathname);
    if (proof && url.origin === siteOrigin && (request.method === 'GET' || request.method === 'HEAD')
      && env.PUBLIC_CONVEX_URL && /^https:\/\/[a-z0-9-]+\.convex\.cloud$/.test(env.PUBLIC_CONVEX_URL)) {
      const endpoint = env.PUBLIC_CONVEX_URL.replace(/\.cloud$/, '.site') + '/indexnow/verify';
      const check = await fetch(endpoint, {
        // The pinned Workers compatibility date predates redirect: 'error'.
        // Do not follow redirects. Only the exact 204 below can verify a key.
        method: 'POST', body: proof[1], redirect: 'manual', signal: AbortSignal.timeout(5000),
      }).catch(() => null);
      if (check?.status !== 204) return new Response(null, { status: check?.status === 404 ? 404 : 503 });
      return new Response(request.method === 'HEAD' ? null : proof[1], {
        headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' },
      });
    }
    if (pathname.startsWith('/api/')) return new Response('Not found', { status: 404, headers: { 'cache-control': 'no-store' } });
  }

  const redirect = routeRedirectResponse(request, redirects);
  if (redirect) return redirect;
  const retired = routeRetirementResponse(request, retirements);
  if (retired) return retired;
  const assetResponse = await env.ASSETS.fetch(request);
  // The platform 404-page navigation fallback would intercept case aliases,
  // retirements and the IndexNow proof before this script could run.
  if ((assetResponse.status === 404 || pathname === '/404/') && !pathname.endsWith('.md')
    && (request.method === 'GET' || request.method === 'HEAD')) {
    const page = pathname === '/404/' ? assetResponse :
      await env.ASSETS.fetch(new Request(new URL('/404/', url), { method: request.method }));
    const headers = new Headers(page.headers);
    headers.set('cache-control', 'no-store');
    return withContext7AskLink(new Response(page.body, { status: 404, headers }));
  }
  const response = withContext7AskLink(withAgentAsset(assetResponse, request));
  // Only resolved public assets have known paths. A missing URL can contain arbitrary private data.
  if (env.A7S_SECRET_KEY && response.ok && url.origin === siteOrigin && crawlerRequest(request) &&
      (request.method === 'GET' || request.method === 'HEAD')) {
    reportCrawler(request, url, response.status, env.A7S_SECRET_KEY, ctx);
  }
  if (crawlerRoute && response.ok) {
    const routed = new Response(response.body, response);
    routed.headers.set('x-blog-route', 'crawler');
    return routed;
  }
  return response;
}
