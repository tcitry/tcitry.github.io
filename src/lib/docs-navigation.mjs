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

/**
 * Sidebar docs tree for one page. The Docs link itself is added by the layout.
 * Post articles get no tree. A page under `/docs/<TopSection>/...` gets that
 * top-level section's entire subtree. Every other page, including `/docs/`,
 * gets the full tree. A returned branch is a copy of the shared navigation.
 */
export function scopeDocsNavigation(nodes, page) {
  if (!page || isPostArticle(page)) return [];
  if (!isDocsBranchPage(page)) return nodes.map(cloneNode);
  const top = nodes.find((node) => nodeIncludes(node, page.id));
  return top ? [cloneNode(top)] : [];
}
