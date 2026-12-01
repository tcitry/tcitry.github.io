import { context7AskSearchSection } from './context7-ask.mjs';
import { assetPathname, publicURL } from './public-url.mjs';
import { NOINDEX_FOLLOW } from './seo-indexing.mjs';

const AGENT_INDEXES = new Set(['/llms.txt', '/llms-full.txt']);

/**
 * The site has no Accept negotiation. `/path/` keeps serving HTML.
 * Agents read the parallel `/path.md` file (and `/path/index.md` for folder pages).
 */

/** `/docs/guide/` → `/docs/guide.md` and `/docs/guide/index.md`. Home is `/index.md`. */
export function markdownPathnames(url) {
  if (url === '/') return ['/index.md'];
  const trimmed = url.endsWith('/') ? url.slice(0, -1) : url;
  return [`${trimmed}.md`, `${trimmed}/index.md`];
}

/** HTML pathname a Markdown URL mirrors. `/404.md` has no canonical page. */
export function htmlPathFromMarkdown(pathname) {
  const path = assetPathname(String(pathname || '').split(/[?#]/)[0]);
  if (!path.endsWith('.md') || path === '/404.md' || path.endsWith('/404.md')) return null;
  if (path === '/index.md') return '/';
  if (path.endsWith('/index.md')) return path.slice(0, -'index.md'.length);
  return `${path.slice(0, -3)}/`;
}

export function markdownCanonicalURL(pathname) {
  const htmlPath = htmlPathFromMarkdown(pathname);
  return htmlPath ? publicURL(htmlPath) : null;
}

export function markdownNotFoundDocument() {
  return `${context7AskSearchSection({ pageIndex: true }).trimEnd()}\n\n# 页面未找到\n\n这个地址暂时没有对应的 Markdown。\n`;
}

function appendLink(existing, value) {
  if (typeof existing !== 'string' || existing.trim() === '') return value;
  if (existing.includes(value)) return existing;
  return `${existing}, ${value}`;
}

function markdownHeaders(response, pathname) {
  const headers = new Headers(response.headers);
  headers.set('content-type', 'text/markdown; charset=utf-8');
  headers.set('x-robots-tag', NOINDEX_FOLLOW);
  const canonical = markdownCanonicalURL(pathname);
  if (canonical) headers.set('link', appendLink(headers.get('link'), `<${canonical}>; rel="canonical"`));
  else headers.delete('link');
  return headers;
}

/** Markdown mirrors are noindex and canonicalize to the HTML URL. A missing URL has no canonical. */
export function withMarkdownResponse(response, request) {
  const pathname = new URL(request.url).pathname;
  if (!pathname.endsWith('.md')) return response;
  if (response.status === 404) {
    const headers = new Headers(response.headers);
    headers.set('content-type', 'text/markdown; charset=utf-8');
    headers.set('x-robots-tag', NOINDEX_FOLLOW);
    headers.set('cache-control', 'no-store');
    headers.delete('link');
    return new Response(markdownNotFoundDocument(), { status: 404, headers });
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: markdownHeaders(response, pathname),
  });
}

/** `llms.txt` stays a plain-text index. Markdown URLs gain robots and canonical headers. */
export function withAgentAsset(response, request) {
  const pathname = assetPathname(new URL(request.url).pathname);
  if (!AGENT_INDEXES.has(pathname)) return withMarkdownResponse(response, request);
  if (response.status === 404) return response;
  const headers = new Headers(response.headers);
  headers.set('content-type', 'text/plain; charset=utf-8');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
