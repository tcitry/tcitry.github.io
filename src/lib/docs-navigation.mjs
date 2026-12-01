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
