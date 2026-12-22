import { context7AskLinkValue } from './context7-ask.mjs';

/**
 * Indexing policy for canonical pages, tag hubs, date archives, categories,
 * and pagination. Layout robots, sitemap selection, `_headers`, and the
 * production/preview verifiers all read this module.
 *
 * Pagination never adds noindex by itself. Page 2+ of an indexable listing drops
 * out of the sitemap but stays followable. Archive, year archive, and year
 * category listings are a single page: their old `/page/N/` URLs are not
 * generated. A paginated URL inherits noindex only when its listing root is
 * already an aggregation page.
 */

export const NOINDEX_FOLLOW = 'noindex, follow';
export const NOINDEX_NOFOLLOW = 'noindex, nofollow';

const AGGREGATION_ROOTS = ['/archives/', '/categories/', '/tags/'];
const PAGINATION = /^(.*\/)page\/(\d+)\/$/;
const INDEXING_DIRECTIVES = new Set(['all', 'none', 'index', 'noindex', 'follow', 'nofollow']);

export function canonicalPath(url) {
  if (typeof url !== 'string' || !url.startsWith('/')) return '/';
  const path = url.split(/[?#]/)[0];
  if (!path || path === '/') return '/';
  return path.endsWith('/') ? path : `${path}/`;
}

export function pageNumberFromPath(url) {
  const match = PAGINATION.exec(canonicalPath(url));
  if (!match) return 1;
  const number = Number(match[2]);
  return Number.isInteger(number) && number > 1 ? number : 1;
}

const REMOVED_LISTING_PAGINATION = [
  [/^\/archives\/page\/\d+\/$/, () => '/archives/'],
  [/^\/archives\/(\d{4})\/page\/\d+\/$/, (match) => `/archives/${match[1]}/`],
  [/^\/categories\/(\d{4})\/page\/\d+\/$/, (match) => `/categories/${match[1]}/`],
];

/**
 * Old archive and year-listing pagination URLs redirect to the single listing
 * page when that page is still canonical. Homepage, posts, weekly, and tag
 * pagination are unchanged.
 */
export function collapsedListingAliases(paths, canonicalUrls) {
  const canonical = new Set([...canonicalUrls].map((url) => canonicalPath(url)));
  const aliases = [];
  for (const path of paths) {
    const url = canonicalPath(path);
    if (canonical.has(url)) continue;
    for (const [pattern, target] of REMOVED_LISTING_PAGINATION) {
      const match = pattern.exec(url);
      if (!match) continue;
      const to = target(match);
      if (canonical.has(to)) aliases.push([url, to]);
      break;
    }
  }
  return aliases;
}

/**
 * Structural aggregation decision. Independent of preview vs production.
 * @returns {'noindex, follow' | null}
 */
export function aggregationRobots(url) {
  const path = canonicalPath(url);
  return AGGREGATION_ROOTS.some(root => path.startsWith(root)) ? NOINDEX_FOLLOW : null;
}

/**
 * Meta robots content for a rendered page.
 * Preview (and any non-production environment) stays `noindex, nofollow`.
 * Production omits the meta on indexable pages.
 * @returns {string | undefined}
 */
export function robotsContent({ environment = 'preview', notFound = false, pageType, url } = {}) {
  if (notFound) return environment === 'production' ? 'noindex' : NOINDEX_NOFOLLOW;
  if (environment !== 'production') return NOINDEX_NOFOLLOW;
  if (pageType === 'reader') return NOINDEX_NOFOLLOW;
  return aggregationRobots(url) ?? undefined;
}

/**
 * @param {object} [options]
 * @param {'production' | 'preview' | string} [options.environment]
 * @param {{ url?: string, type?: string }} [options.page]
 * @param {boolean} [options.notFound]
 * @returns {string | undefined}
 */
export function pageRobots(options = {}) {
  const { environment, page, notFound = false } = options;
  return robotsContent({
    environment,
    notFound,
    pageType: page?.type,
    url: page?.url,
  });
}

/**
 * Sitemap eligibility is structural: the same URLs are omitted in preview and production.
 * `options.omit` is a set of canonical paths, used for empty docs section shells.
 */
export function includeInSitemap(url, options = {}) {
  const raw = typeof url === 'string' ? url.split(/[?#]/)[0] : '';
  // Agent indexes and Markdown mirrors stay fetchable and out of the HTML sitemap.
  if (/(?:^|\/)llms(?:-full)?\.txt\/?$/.test(raw) || /\.md\/?$/.test(raw)) return false;
  const path = canonicalPath(url);
  if (path === '/email/unsubscribe/') return false;
  if (pageNumberFromPath(path) > 1) return false;
  if (aggregationRobots(path)) return false;
  if (options.omit?.has?.(path)) return false;
  return true;
}

export function indexingDirectives(value) {
  return String(value || '').toLowerCase().split(/[\s,;:]+/).filter(token => INDEXING_DIRECTIVES.has(token));
}

/** Empty header does not contradict HTML. Explicit directives must not disagree. */
export function indexingConflict(htmlRobots, headerRobots) {
  const html = new Set(indexingDirectives(htmlRobots));
  const header = new Set(indexingDirectives(headerRobots));
  if (header.size === 0) return null;
  if (header.has('follow') && header.has('nofollow')) return 'X-Robots-Tag lists both follow and nofollow';
  if (header.has('index') && header.has('noindex')) return 'X-Robots-Tag lists both index and noindex';
  const htmlNoindex = html.has('noindex') || html.has('none');
  const headerNoindex = header.has('noindex') || header.has('none');
  const htmlNofollow = html.has('nofollow') || html.has('none');
  const headerNofollow = header.has('nofollow') || header.has('none');
  if (htmlNoindex !== headerNoindex) return 'HTML robots and X-Robots-Tag disagree on noindex';
  if (htmlNofollow !== headerNofollow) return 'HTML robots and X-Robots-Tag disagree on nofollow';
  if ((html.has('follow') || html.has('all')) && headerNofollow) return 'HTML robots follow contradicts X-Robots-Tag nofollow';
  return null;
}

/** Production `_headers` paths whose X-Robots-Tag is `noindex, follow`. */
export function aggregationHeaderRules() {
  return AGGREGATION_ROOTS.map(root => [`${root}*`, NOINDEX_FOLLOW]);
}

export function renderAggregationHeaders() {
  return aggregationHeaderRules().map(([path, robots]) => `${path}\n  X-Robots-Tag: ${robots}\n`).join('\n');
}

/** Full Cloudflare `_headers` document. Preview keeps the sitewide noindex header and adds no aggregation rules. */
export function renderAssetHeaders({ production = false } = {}) {
  const base = `/*\n  X-Content-Type-Options: nosniff\n  Referrer-Policy: strict-origin-when-cross-origin\n${production ? '' : '  X-Robots-Tag: noindex, nofollow\n'}\n/_astro/*\n  Cache-Control: public, max-age=31536000, immutable\n  Access-Control-Allow-Origin: *\n\n/search/recent.json\n  Cache-Control: no-cache\n`;
  // HTML routes use force-trailing-slash. Keep search off scripts, feeds and Markdown.
  const pages = ['/', '/*/'].map(route => `\n${route}\n  Link: ${context7AskLinkValue()}\n`).join('');
  const indexes = `\n/llms.txt\n  Content-Type: text/plain; charset=utf-8\n\n/llms-full.txt\n  Content-Type: text/plain; charset=utf-8\n`;
  if (!production) return `${base}${pages}${indexes}`;
  // Preview already noindex/nofollows `/*`. Production names Markdown mirrors here;
  // the Worker still sets each file's canonical Link header.
  const markdown = `\n/*.md\n  Content-Type: text/markdown; charset=utf-8\n  X-Robots-Tag: ${NOINDEX_FOLLOW}\n\n/index.md\n  Content-Type: text/markdown; charset=utf-8\n  X-Robots-Tag: ${NOINDEX_FOLLOW}\n`;
  return `${base}${pages}\n${renderAggregationHeaders()}${markdown}${indexes}`;
}

/** Robots directives from the `_headers` rules that match a request path. Mirrors scripts/verify-build.mjs. */
export function headerRobotsValue(text, url) {
  const rules = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (!/^\s/.test(line)) {
      const pattern = line.trim().split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*');
      rules.push({ pattern: new RegExp(`^${pattern}$`), robots: [] });
    } else if (/^\s*x-robots-tag:/i.test(line)) {
      if (!rules.length) throw new Error('Header rule must have a path');
      rules.at(-1).robots.push(line.slice(line.indexOf(':') + 1).trim());
    }
  }
  return rules.filter(rule => rule.pattern.test(url)).flatMap(rule => rule.robots).join(', ');
}
