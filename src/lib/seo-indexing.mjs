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

export const TAG_HUB_MIN_PAGES = 20;
export const NOINDEX_FOLLOW = 'noindex, follow';
export const NOINDEX_NOFOLLOW = 'noindex, nofollow';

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

/** Listing root for a paginated URL. `/posts/page/2/` → `/posts/`, `/page/2/` → `/`. */
export function listingRoot(url) {
  const path = canonicalPath(url);
  const match = PAGINATION.exec(path);
  return match ? match[1] : path;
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

export function tagPageCount(url, tags = [], pageCount) {
  const root = listingRoot(url);
  if (Array.isArray(tags)) {
    const term = tags.find(tag => tag?.url === root);
    if (term) return Array.isArray(term.pageIds) ? term.pageIds.length : 0;
  }
  if (Number.isInteger(pageCount) && pageCount >= 0) return pageCount;
  return undefined;
}

function isIndexableTagHub(url, options = {}) {
  const root = listingRoot(url);
  if (!/^\/tags\/[^/]+\/$/.test(root)) return false;
  const count = tagPageCount(url, options.tags, options.pageCount);
  return Number.isInteger(count) && count >= TAG_HUB_MIN_PAGES;
}

/**
 * Structural aggregation decision. Independent of preview vs production.
 * @returns {'noindex, follow' | null}
 */
export function aggregationRobots(url, options = {}) {
  const root = listingRoot(url);
  if (root === '/archives/' || root.startsWith('/archives/')) return NOINDEX_FOLLOW;
  if (root === '/categories/' || root.startsWith('/categories/')) return NOINDEX_FOLLOW;
  if (root === '/tags/' || (root.startsWith('/tags/') && !isIndexableTagHub(url, options))) return NOINDEX_FOLLOW;
  return null;
}

/**
 * Meta robots content for a rendered page.
 * Preview (and any non-production environment) stays `noindex, nofollow`.
 * Production omits the meta on indexable pages.
 * @returns {string | undefined}
 */
export function robotsContent({ environment = 'preview', notFound = false, pageType, url, tags, pageCount } = {}) {
  if (notFound) return environment === 'production' ? 'noindex' : NOINDEX_NOFOLLOW;
  if (environment !== 'production') return NOINDEX_NOFOLLOW;
  if (pageType === 'reader') return NOINDEX_NOFOLLOW;
  return aggregationRobots(url, { tags, pageCount }) ?? undefined;
}

/**
 * @param {object} [options]
 * @param {'production' | 'preview' | string} [options.environment]
 * @param {{ url?: string, type?: string }} [options.page]
 * @param {Array<{ url?: string, pageIds?: string[] }>} [options.tags]
 * @param {boolean} [options.notFound]
 * @param {number} [options.pageCount]
 * @returns {string | undefined}
 */
export function pageRobots(options = {}) {
  const { environment, page, tags, notFound = false, pageCount } = options;
  return robotsContent({
    environment,
    notFound,
    pageType: page?.type,
    url: page?.url,
    tags,
    pageCount,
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
  if (aggregationRobots(path, options)) return false;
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

function thinTagHeaderPath(tag) {
  const url = tag?.url;
  if (typeof url !== 'string' || !url.startsWith('/tags/') || url === '/tags/') return null;
  if (!url.endsWith('/') || /[\s#?*]/.test(url)) return null;
  const count = Array.isArray(tag.pageIds) ? tag.pageIds.length : 0;
  if (count >= TAG_HUB_MIN_PAGES) return null;
  return `${url}*`;
}

/** Production `_headers` paths whose X-Robots-Tag is `noindex, follow`. */
export function aggregationHeaderRules(tags = []) {
  const rules = [
    ['/archives/*', NOINDEX_FOLLOW],
    ['/categories/*', NOINDEX_FOLLOW],
    ['/tags/', NOINDEX_FOLLOW],
    ['/tags/index.html', NOINDEX_FOLLOW],
  ];
  const seen = new Set(rules.map(([path]) => path));
  const thin = [];
  for (const tag of Array.isArray(tags) ? tags : []) {
    const path = thinTagHeaderPath(tag);
    if (!path || seen.has(path)) continue;
    seen.add(path);
    thin.push(path);
  }
  thin.sort((left, right) => left.localeCompare(right));
  for (const path of thin) rules.push([path, NOINDEX_FOLLOW]);
  return rules;
}

export function renderAggregationHeaders(tags = []) {
  return aggregationHeaderRules(tags).map(([path, robots]) => `${path}\n  X-Robots-Tag: ${robots}\n`).join('\n');
}

/** Full Cloudflare `_headers` document. Preview keeps the sitewide noindex header and adds no aggregation rules. */
export function renderAssetHeaders({ production = false, tags = [] } = {}) {
  const base = `/*\n  X-Content-Type-Options: nosniff\n  Referrer-Policy: strict-origin-when-cross-origin\n${production ? '' : '  X-Robots-Tag: noindex, nofollow\n'}\n/_astro/*\n  Cache-Control: public, max-age=31536000, immutable\n  Access-Control-Allow-Origin: *\n\n/search/recent.json\n  Cache-Control: no-cache\n`;
  const indexes = `\n/llms.txt\n  Content-Type: text/plain; charset=utf-8\n\n/llms-full.txt\n  Content-Type: text/plain; charset=utf-8\n`;
  if (!production) return `${base}${indexes}`;
  // Preview already noindex/nofollows `/*`. Production names Markdown mirrors here;
  // the Worker still sets each file's canonical Link header.
  const markdown = `\n/*.md\n  Content-Type: text/markdown; charset=utf-8\n  X-Robots-Tag: ${NOINDEX_FOLLOW}\n\n/index.md\n  Content-Type: text/markdown; charset=utf-8\n  X-Robots-Tag: ${NOINDEX_FOLLOW}\n`;
  return `${base}\n${renderAggregationHeaders(tags)}${markdown}${indexes}`;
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
