import { canonicalPath } from './seo-indexing.mjs';

/** Same visible-text check as `hasAuthoredHtml` in the sidebar helper. */
function hasVisibleHtml(html) {
  return String(html || '').replace(/<[^>]*>/g, ' ').replace(/&(?:nbsp|#160);/gi, ' ').trim().length > 0;
}

const SECTION_INDEX = /(?:^|\/)_index\.mdx?$/i;
const OVERVIEW_FILE = /(?:^|\/)00-overview\.mdx?$/i;

/** `prepare-content` copies the sibling overview URL here for clickable sidebars. */
export const DOCS_SECTION_OVERVIEW_PARAM = 'sectionOverview';

function directoryOf(source) {
  const value = String(source || '').replaceAll('\\', '/');
  const slash = value.lastIndexOf('/');
  if (slash <= 0) return '';
  return value.slice(0, slash);
}

/** Directory of a hand-written docs `_index`, or empty for synthesized sections. */
export function docsSectionDirectory(page) {
  const source = String(page?.source || '').replaceAll('\\', '/');
  if (!SECTION_INDEX.test(source)) return '';
  return directoryOf(source);
}

/**
 * Docs branch sections only. `/docs/` stays the landing page even when its
 * markdown body is empty and `docs/00-overview.md` exists beside it.
 */
export function isDocsBranchSection(page) {
  if (!page || page.kind !== 'section') return false;
  if (page.url === '/docs/') return false;
  return page.section === 'docs' || String(page.url || '').startsWith('/docs/');
}

/** `_index` with no visible prose. Markup-only bodies stay shells. */
export function isEmptyDocsSectionShell(page) {
  return isDocsBranchSection(page) && !hasVisibleHtml(page?.html);
}

function overviewCandidates(page, pages) {
  const directory = docsSectionDirectory(page);
  if (!directory) return [];
  const matches = [];
  for (const candidate of pages) {
    if (!candidate || candidate === page || candidate.kind === 'section' || candidate.redirect) continue;
    const source = String(candidate.source || '').replaceAll('\\', '/');
    if (directoryOf(source) !== directory || !OVERVIEW_FILE.test(source)) continue;
    if (typeof candidate.url !== 'string' || !candidate.url.startsWith('/') || candidate.url === page.url) continue;
    matches.push(candidate);
  }
  matches.sort((left, right) => {
    const preference = (item) => (item.url.endsWith('/00-overview/') ? 0 : 1);
    return preference(left) - preference(right) || left.url.localeCompare(right.url);
  });
  return matches;
}

/** Canonical URL of the sibling `00-overview` page, or empty when this shell should stay published. */
export function docsSectionOverviewTarget(page, pages) {
  if (!isEmptyDocsSectionShell(page)) return '';
  return overviewCandidates(page, pages)[0]?.url || '';
}

/** `[sectionUrl, overviewUrl]` for empty shells that have a sibling overview page. */
export function docsSectionOverviewRedirects(pages) {
  const pairs = [];
  for (const page of pages) {
    const target = docsSectionOverviewTarget(page, pages);
    if (target) pairs.push([page.url, target]);
  }
  return pairs;
}

/** Follow section-shell redirects to the overview URL. Other URLs pass through. */
export function resolveDocsSectionRedirect(url, pairs) {
  const targets = pairs instanceof Map ? pairs : new Map(pairs);
  const seen = new Set();
  let current = url;
  while (targets.has(current)) {
    if (seen.has(current)) return current;
    seen.add(current);
    current = targets.get(current);
  }
  return current;
}

/** Canonical paths of every empty docs section shell, with or without an overview sibling. */
export function emptyDocsSectionShellPaths(pages) {
  const paths = new Set();
  for (const page of pages) {
    if (!isEmptyDocsSectionShell(page)) continue;
    paths.add(canonicalPath(page.url));
  }
  return paths;
}

/** Record the overview URL so a clickable shell links at the page the section 301s to. */
export function annotateDocsSectionOverviews(pages) {
  for (const page of pages) {
    const target = docsSectionOverviewTarget(page, pages);
    if (!target) continue;
    page.params = { ...(page.params || {}), [DOCS_SECTION_OVERVIEW_PARAM]: target };
  }
  return pages;
}
