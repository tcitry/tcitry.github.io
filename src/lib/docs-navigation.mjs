const dateValue = (value) => Date.parse(value) || 0;
// Hugo's Chinese collator puts ASCII titles before Han titles; browser Intl
// defaults put Han first. Preserve the existing menu and equal-date ordering.
export const compareLegacyTitles = (a, b) =>
  Number(!/^$|^[\x00-\x7f]/.test(a)) - Number(!/^$|^[\x00-\x7f]/.test(b)) || a.localeCompare(b, 'zh-CN');
const sortTitle = (page) => String(page.params.legacySortTitle ?? page.params.linktitle ?? page.title);
export const byDate = (a, b) =>
  dateValue(b.date) - dateValue(a.date) || compareLegacyTitles(sortTitle(a), sortTitle(b));
const isDocsRoot = (page) => page.parent === '/docs/';
const docsRootSortTitle = (page) => page.title.replace(/^[\p{P}\s]+/u, '');
export const byMenu = (a, b) => {
  if (isDocsRoot(a) && isDocsRoot(b)) return compareLegacyTitles(docsRootSortTitle(a), docsRootSortTitle(b));
  const aWeight = a.weight || Number.MAX_SAFE_INTEGER;
  const bWeight = b.weight || Number.MAX_SAFE_INTEGER;
  return aWeight - bWeight || byDate(a, b);
};

export function buildDocsNavigation(pages) {
  const nodes = new Map();
  // Build the complete tree before pruning: removing hidden parents first would
  // incorrectly promote their descendants to the visible root navigation.
  for (const page of pages.filter(item => item.section === 'docs')) {
    nodes.set(page.id, { page, children: [] });
  }
  const roots = [];
  const urlNodes = new Map([...nodes.values()].map(node => [node.page.url, node]));
  const sourceNodes = new Map([...nodes.values()].map(node => [node.page.source, node]));
  for (const node of nodes.values()) {
    if (node.page.url === '/docs/') continue;
    const parent = nodes.get(node.page.parent) || urlNodes.get(node.page.parent) || sourceNodes.get(node.page.parent);
    if (parent && parent.page.url !== '/docs/' && parent !== node) parent.children.push(node);
    else roots.push(node);
  }
  const sort = (items) => {
    items.sort((a, b) => byMenu(a.page, b.page));
    items.forEach(item => sort(item.children));
  };
  const visible = (items) => items
    .filter(node => !node.page.hidden && (node.page.kind === 'section' || Boolean(node.page.html)))
    .map(node => ({ ...node, children: visible(node.children) }));
  const result = visible(roots);
  sort(result);
  return result;
}

function cloneNode(node) {
  return { page: node.page, children: node.children.map(cloneNode) };
}
function nodeIncludes(node, id) {
  return Boolean(id) && (node.page.id === id || node.children.some((child) => nodeIncludes(child, id)));
}

/** One article at `/posts/<slug>/`. The `/posts/` index and its pagination are listings. */
export function isPostArticle(page) {
  if (!page || page.kind !== 'page' || typeof page.url !== 'string') return false;
  if (!page.url.startsWith('/posts/') || page.url === '/posts/') return false;
  return !/^\/posts\/page\/\d+\/$/.test(page.url);
}

/** Any docs URL below the docs root, whether it is a folder or a page. */
export function isDocsBranchPage(page) {
  return typeof page?.url === 'string' && page.url.startsWith('/docs/') && page.url !== '/docs/';
}

function normalizePath(url) {
  if (typeof url !== 'string' || !url.startsWith('/')) return '';
  const pathname = url.split(/[?#]/, 1)[0];
  let decoded = pathname;
  try {
    decoded = pathname.split('/').map((part) => (part ? decodeURIComponent(part) : '')).join('/');
  } catch {
    decoded = pathname;
  }
  if (decoded.length > 1 && !decoded.endsWith('/')) return `${decoded}/`;
  return decoded;
}

/**
 * `path` is `root` or a page inside it. A trailing slash on `root` is the segment
 * boundary, so `/docs/App/` does not contain `/docs/Apple/` or `/docs/Apple/AppKit/`.
 */
export function isPathWithin(path, root) {
  const current = normalizePath(path);
  const base = normalizePath(root);
  if (!current || !base) return false;
  return current === base || current.startsWith(base);
}

/** `/docs/<Section>/` for a docs URL. Empty for the docs index and every non-docs URL. */
export function docsSectionRoot(url) {
  const parts = normalizePath(url).split('/').filter(Boolean);
  if (parts[0] !== 'docs' || parts.length < 2) return '';
  return `/docs/${parts[1]}/`;
}

/** Archived docs can keep a legacy URL while appearing under their source directory. */
export function docsNavigationSection(page) {
  const source = page?.source;
  if (page?.params?.bookSectionFromSource === true && typeof source === 'string' && /^docs\/[^/]+\//.test(source)) {
    return docsSectionRoot('/' + source);
  }
  return docsSectionRoot(page?.url);
}

function belongsToDocsSection(page, sectionRoot) {
  const section = docsNavigationSection(page);
  return !section || section === sectionRoot;
}

function pruneToSection(node, sectionRoot) {
  return {
    page: node.page,
    children: node.children
      .filter((child) => belongsToDocsSection(child.page, sectionRoot))
      .map((child) => pruneToSection(child, sectionRoot)),
  };
}

function markIds(node, ids) {
  ids.add(node.page.id);
  for (const child of node.children) markIds(child, ids);
}

function collectSectionNodes(nodes, sectionRoot, skip) {
  const found = [];
  const visit = (items) => {
    for (const node of items) {
      if (!skip.has(node.page.id) && docsNavigationSection(node.page) === sectionRoot) {
        const copy = pruneToSection(node, sectionRoot);
        found.push(copy);
        markIds(copy, skip);
        continue;
      }
      visit(node.children);
    }
  };
  visit(nodes);
  return found;
}

/**
 * Sidebar docs tree for one page. The Docs link itself is added by the layout.
 * Post articles get no tree. A page under `/docs/<TopSection>/...` gets that
 * top-level section's entire subtree. Membership normally uses the public URL's
 * section segment, so `/docs/App/` and `/docs/Apple/` never include each other. A URL
 * outside `/docs/` stays on the parent it was given. Every other page, including
 * `/docs/`, gets the full tree. A returned branch is a copy of the shared navigation.
 */
export function scopeDocsNavigation(nodes, page) {
  if (!page || isPostArticle(page)) return [];
  if (!isDocsBranchPage(page)) return nodes.map(cloneNode);
  const sectionRoot = docsNavigationSection(page);
  if (!sectionRoot) return [];
  const top = nodes.find((node) => normalizePath(node.page.url) === sectionRoot)
    || nodes.find((node) => belongsToDocsSection(node.page, sectionRoot) && nodeIncludes(node, page.id));
  if (!top) return collectSectionNodes(nodes, sectionRoot, new Set());
  const scoped = pruneToSection(top, sectionRoot);
  const skip = new Set();
  markIds(scoped, skip);
  scoped.children.push(...collectSectionNodes(nodes, sectionRoot, skip));
  return [scoped];
}
