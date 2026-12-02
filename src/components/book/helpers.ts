import type { ContentPage, NavigationNode, Heading } from '../../lib/types';

export function param(page: ContentPage, name: string): unknown {
  return page.params[name] ?? page.params[name.toLowerCase()];
}
export function bookTitle(page: ContentPage): string {
  return String(param(page, 'linkTitle') || param(page, 'bookTitle') || page.title);
}
export function dateText(value: string, format: 'short' | 'long' | 'month' | 'dots' = 'short'): string {
  if (!value || value.startsWith('0001')) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  if (format === 'short') return date.toISOString().slice(0, 10);
  if (format === 'dots') return date.toISOString().slice(0, 10).replaceAll('-', '.');
  return new Intl.DateTimeFormat('en-US', { year: 'numeric', month: 'short', ...(format === 'long' ? { day: 'numeric' as const } : {}), timeZone: 'UTC' }).format(date);
}
const GENERIC_DOCS_TITLES = new Set(['overview', '文档导航', 'index', '目录', '概览', '总览', 'readme']);
const titleCase = (value: string) => value.replace(/(^|[ _-])(\p{L})/gu, (_, prefix: string, letter: string) => prefix + letter.toLocaleUpperCase());

/** Exact overview/index titles that should not occupy the front of a search result alone. */
export function isGenericDocsTitle(title: string): boolean {
  return GENERIC_DOCS_TITLES.has(title.trim().toLocaleLowerCase());
}

/**
 * True when `label` already appears as its own name in `title`.
 * Latin names need a letter/number boundary so `View` does not match `Overview`.
 * Han names match as a substring because Chinese titles do not separate words.
 */
export function includesDirectoryLabel(title: string, label: string): boolean {
  const needle = label.trim().toLocaleLowerCase();
  if (!needle) return false;
  const haystack = title.toLocaleLowerCase();
  if (/\p{Script=Han}/u.test(needle)) return haystack.includes(needle);
  let from = 0;
  const boundary = (char: string) => char === '' || !/[\p{L}\p{N}]/u.test(char);
  while (from <= haystack.length) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) return false;
    const before = at === 0 ? '' : haystack[at - 1];
    const after = haystack[at + needle.length] ?? '';
    if (boundary(before) && boundary(after)) return true;
    from = at + needle.length;
  }
  return false;
}

/**
 * `<title>` and the mobile header. SEO.astro renders this string as-is and does not append the site name,
 * so callers must not add another " — LYon's Blog" suffix.
 * Docs articles lead with the article title. Generic index titles keep the directory first.
 * A docs section root uses its front matter title. The sidebar keeps `linkTitle` via `bookTitle`.
 */
export function headTitle(page: ContentPage): string {
  const parts = page.source.replaceAll('\\', '/').split('/');
  const filename = (parts.pop() || '').replace(/\.(?:md|mdx)$/i, '');
  const directoryLabel = titleCase(parts[parts.length - 1] || '');
  if (page.type === 'docs' && page.source) {
    if (page.kind === 'section') return page.title.trim() || directoryLabel;
    const articleTitle = page.title.trim();
    if (!articleTitle) return titleCase(filename);
    if (!directoryLabel || includesDirectoryLabel(articleTitle, directoryLabel)) return articleTitle;
    if (isGenericDocsTitle(articleTitle)) return `${directoryLabel} — ${articleTitle}`;
    return `${articleTitle} — ${directoryLabel}`;
  }
  if (page.type === 'weekly' && page.source) {
    if (page.kind === 'section') return directoryLabel;
    return page.title ? `${filename} ${page.title}` : titleCase(filename);
  }
  return bookTitle(page);
}
/** Hugo uses the frontmatter date's own calendar day, even when it has an offset. */
export function displayDate(page: ContentPage, format: 'short' | 'dots' | 'month' | 'localized' = 'short'): string {
  const raw = param(page, 'date');
  const original = typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}/.test(raw) ? raw.slice(0, 10) : dateText(page.date);
  if (!original || original.startsWith('0001')) return '';
  if (format === 'short') return original;
  if (format === 'dots') return original.replaceAll('-', '.');
  const [year, month, day] = original.split('-').map(Number);
  if (format === 'localized') return `${month}月 ${day}, ${year}`;
  return new Intl.DateTimeFormat('en-US', { year: 'numeric', month: 'short', timeZone: 'UTC' }).format(new Date(`${original}T00:00:00Z`));
}
export function excerpt(value: string, length = 200): string {
  const characters = Array.from(value);
  return characters.length > length ? `${characters.slice(0, length).join('').trimEnd()} …` : value;
}
export function byDate(pages: ContentPage[]): ContentPage[] {
  return [...pages].sort((a, b) => b.date.localeCompare(a.date) || a.title.localeCompare(b.title, 'zh-CN'));
}
export function groups(pages: ContentPage[], format: 'year' | 'month' = 'year') {
  const result: { key: string; pages: ContentPage[] }[] = [];
  for (const page of pages) {
    const key = displayDate(page).slice(0, format === 'year' ? 4 : 7) || '未标注日期';
    let group = result.find((item) => item.key === key);
    if (!group) { group = { key, pages: [] }; result.push(group); }
    group.pages.push(page);
  }
  return result;
}
export function flattenNavigation(nodes: NavigationNode[]): ContentPage[] {
  return nodes.flatMap((node) => [...(node.page.html && !node.page.hidden ? [node.page] : []), ...flattenNavigation(node.children)]);
}
export function includesPage(node: NavigationNode, id: string): boolean {
  return node.page.id === id || node.children.some((child) => includesPage(child, id));
}
export function isNavigationNode(node: NavigationNode): boolean {
  return !node.page.hidden && (node.page.kind !== 'page' || Boolean(node.page.html));
}
/** Rendered markdown that contains visible text. Empty markup still counts as an unauthored folder. */
export function hasAuthoredHtml(html: string): boolean {
  return String(html || '').replace(/<[^>]*>/g, ' ').replace(/&(?:nbsp|#160);/gi, ' ').trim().length > 0;
}
/** Collapsed sections without prose stay expandable labels. A docs folder links only when its `_index` has written text. */
export function navigationHref(page: ContentPage): string | undefined {
  const prose = page.section === 'docs' && page.kind === 'section' ? hasAuthoredHtml(page.html) : Boolean(page.html);
  if (page.collapse && !prose) return undefined;
  // Empty shells that 301 to a sibling overview should not keep a sidebar href
  // on the retired URL. `prepare-content` records that target as sectionOverview.
  const overview = !prose && page.section === 'docs' && page.kind === 'section' ? param(page, 'sectionOverview') : undefined;
  const href = param(page, 'bookHref') || (typeof overview === 'string' && overview.startsWith('/') ? overview : '') || page.url;
  return href ? String(href) : undefined;
}
/** Labels and hrefs the theme actually emits, in walk order. */
export function sidebarLinkKeys(nodes: NavigationNode[]): string[] {
  const keys: string[] = [];
  const visit = (items: NavigationNode[]) => {
    for (const node of items) {
      if (!isNavigationNode(node)) continue;
      keys.push(`${navigationHref(node.page) ?? ''}\n${bookTitle(node.page).replace(/\s+/g, ' ').trim()}`);
      visit(node.children);
    }
  };
  visit(nodes);
  return keys;
}

export function breadcrumb(page: ContentPage): string {
  if (page.type !== 'docs') return '';
  const parts = page.source.replaceAll('\\', '/').split('/').slice(0, -1);
  const docsIndex = parts.findIndex((part) => part.toLowerCase() === 'docs');
  return parts.slice(Math.max(docsIndex + 1, parts.length - 2)).join(' » ');
}
export function timelineBlocks(page: ContentPage | undefined) {
  if (!page) return [];
  return [...page.html.matchAll(/<h2\b([^>]*)>([\s\S]*?)<\/h2>([\s\S]*?)(?=<h2\b|$)/g)].map((match) => ({
    id: /\bid="([^"]*)"/.exec(match[1])?.[1] || '',
    title: match[2].replace(/<a\b[^>]*class="anchor"[^>]*>[\s\S]*?<\/a>/g, '').replace(/<[^>]+>/g, '').replace(/\s*#\s*$/, '').trim(),
    html: match[3],
  }));
}
export interface HeadingNode extends Heading { children: HeadingNode[] }
export function headingTree(headings: Heading[]): HeadingNode[] {
  const root: HeadingNode = { depth: 0, slug: '', text: '', children: [] };
  const stack: HeadingNode[] = [root];
  for (const heading of headings.filter((h) => h.depth <= 4)) {
    while (stack.length > 1 && stack[stack.length - 1].depth >= heading.depth) stack.pop();
    // Hugo's TOC preserves skipped levels, including H2 as the first heading.
    while (stack[stack.length - 1].depth < heading.depth - 1) {
      const placeholder: HeadingNode = { depth: stack[stack.length - 1].depth + 1, slug: '', text: '', children: [] };
      stack[stack.length - 1].children.push(placeholder); stack.push(placeholder);
    }
    const node: HeadingNode = { ...heading, children: [] };
    stack[stack.length - 1].children.push(node); stack.push(node);
  }
  return root.children;
}

export { readingMinutes } from '../../lib/reading-time.mjs';
