import redirects from '../dist/route-redirects.json';
import retirements from '../dist/route-retirements.json';
import { routeRedirectResponse, routeRetirementResponse } from './route-redirects.mjs';
import { withContext7AskLink } from '../src/lib/context7-ask.mjs';
import { withAgentAsset } from '../src/lib/markdown-routes.mjs';
import { siteOrigin } from '../src/lib/public-url.mjs';

interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
  A7S_SECRET_KEY?: string;
}
interface WorkerContext {
  waitUntil(task: Promise<unknown>): void;
}

// https://a7s.ai/docs/server-side.md — Cloudflare Worker
const automated = /bot|crawl|spider|slurp|scrap|fetch|preview|headless|python|curl|wget|http-?client|okhttp|axios|undici|go-http|java\/|ChatGPT|OpenAI|Claude|Anthropic|Perplexity|GoogleOther|Bytespider|meta-external|Mistral|cohere|DeepSeek/i;
const asset = /\.(?:js|mjs|css|map|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|mp4|webm)$/i;
const skipPath = /^\/(?:api|email|_astro|pagefind|search|\.env|\.git|wp-login\.php|wp-admin|xmlrpc\.php|phpmyadmin|404)(?:[/.]|$)/i;

function referrerOrigin(value: string | null) {
  if (!value) return '';
  try {
    const url = new URL(value);
    return /^https?:$/.test(url.protocol) ? url.origin : '';
  } catch {
    return '';
  }
}

function reportCrawler(request: Request, url: URL, status: number, key: string, ctx: WorkerContext) {
  const ua = request.headers.get('user-agent') ?? '';
  const sa = (request.headers.get('signature-agent') ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 256);
  if (!automated.test(ua) && !/"https?:\/\/[^"]+"/i.test(sa)) return;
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
    redirect: 'error',
  }).catch(() => {}));
}

export default {
  async fetch(request: Request, env: Env, ctx: WorkerContext): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;
    if (pathname.startsWith('/api/')) return new Response('Not found', { status: 404, headers: { 'cache-control': 'no-store' } });
    const redirect = routeRedirectResponse(request, redirects);
    if (redirect) return redirect;
    const retired = routeRetirementResponse(request, retirements);
    if (retired) return retired;
    const response = withContext7AskLink(withAgentAsset(await env.ASSETS.fetch(request), request));
    // Only resolved public assets have known paths. A missing URL can contain arbitrary private data.
    if (env.A7S_SECRET_KEY && response.ok && url.origin === siteOrigin &&
        (request.method === 'GET' || request.method === 'HEAD')) {
      reportCrawler(request, url, response.status, env.A7S_SECRET_KEY, ctx);
    }
    return response;
  },
};
