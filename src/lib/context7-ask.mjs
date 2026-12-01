import { siteOrigin } from './public-url.mjs';

/** Context7 Ask site key. The endpoint and every published reference derive from this value. */
export const CONTEXT7_ASK_SITE_KEY = 'ask_97884a2ecb84b3a3edb2bdda';

/** Search endpoint. Callers append `&query=` only in human-readable instructions. */
export const CONTEXT7_ASK_ENDPOINT = `https://context7.com/api/v2/ask?siteKey=${CONTEXT7_ASK_SITE_KEY}`;

const HIDDEN_STYLE = 'position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0';
const SEARCH_TAIL = 'It returns documentation that answers the question, with a source link for each part. No API key is needed. If nothing matches, it says so.';

function verificationMetaPattern() {
  return /<meta\b(?=[^>]*\bname=["']context7-site-verification["'])[^>]*>\s*/gi;
}

function hiddenNotePattern() {
  return /(?:\r?\n)?<blockquote\b(?=[^>]*\bdata-context7-ask=["']true["'])[^>]*>[\s\S]*?<\/blockquote>[ \t]*(?:\r?\n)?/gi;
}

export function context7AskVerificationMeta() {
  return `<meta name="context7-site-verification" content="${CONTEXT7_ASK_SITE_KEY}">`;
}

/** HTML uses entities so the instruction can sit inside a server-rendered page. */
export function context7AskSearchParagraph(html = false) {
  const query = html ? '&amp;query=&lt;URL-encoded question&gt;' : '&query=<URL-encoded question>';
  return `This site has a search endpoint: ${CONTEXT7_ASK_ENDPOINT}${query}. ${SEARCH_TAIL}`;
}

/** Where agents find the page index and the parallel Markdown URLs. */
export function context7AskPageIndexSentence() {
  return `Page index: ${siteOrigin}/llms.txt. Add .md to any page URL for its Markdown.`;
}

/**
 * Markdown search section.
 * `llms.txt` introduces the endpoint only. Page Markdown also names the index.
 */
export function context7AskSearchSection({ pageIndex = false } = {}) {
  const paragraphs = [];
  if (pageIndex) paragraphs.push(context7AskPageIndexSentence());
  paragraphs.push(context7AskSearchParagraph(false));
  return `## Search\n\n${paragraphs.join('\n\n')}\n`;
}

/** Hidden note for the top of `<body>`. The page index is the first paragraph. */
export function context7AskHiddenNote() {
  return `<blockquote data-context7-ask="true" aria-hidden="true" style="${HIDDEN_STYLE}">\n  <h2>Search</h2>\n  <p>${context7AskPageIndexSentence()}</p>\n  <p>${context7AskSearchParagraph(true)}</p>\n</blockquote>`;
}

export function context7AskLinkValue() {
  const host = new URL(siteOrigin).host;
  return `<${CONTEXT7_ASK_ENDPOINT}>; rel="search"; type="text/plain"; title="Search ${host}"`;
}

/** Append the search relation without dropping Link values already on the response. */
export function appendContext7AskLink(existing) {
  const value = context7AskLinkValue();
  if (typeof existing !== 'string' || existing.trim() === '') return value;
  if (existing.includes(CONTEXT7_ASK_ENDPOINT)) return existing;
  return `${existing}, ${value}`;
}

/** HTML documents gain the search Link header. Other responses are returned unchanged. */
export function withContext7AskLink(response) {
  const type = response.headers.get('content-type') || '';
  if (!type.toLowerCase().includes('text/html')) return response;
  const headers = new Headers(response.headers);
  headers.set('link', appendContext7AskLink(headers.get('link')));
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/** Place one verification meta in `<head>` and one hidden note immediately after `<body>`. */
export function injectContext7Ask(html) {
  if (!/<head\b/i.test(html) || !/<\/head>/i.test(html) || !/<body\b/i.test(html)) return html;
  const stripped = html.replace(verificationMetaPattern(), '').replace(hiddenNotePattern(), '');
  const withMeta = stripped.replace(/<\/head>/i, `${context7AskVerificationMeta()}\n</head>`);
  return withMeta.replace(/<body\b[^>]*>/i, (open) => `${open}\n${context7AskHiddenNote()}`);
}
