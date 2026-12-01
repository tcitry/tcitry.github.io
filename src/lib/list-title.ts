const GENERIC_LIST_TITLES = new Set(['overview', 'readme', 'index', '索引', '总览', '概览', '文档导航']);

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** Drop a leading weight prefix such as `00-` while keeping names like `C-C++`. */
function humanizeSegment(segment: string): string {
  return decodeSegment(segment).replace(/^\d+[-_\s]+/u, '').trim();
}

function isGenericTitle(title: string): boolean {
  return GENERIC_LIST_TITLES.has(title.trim().toLowerCase());
}

function isGenericSegment(segment: string): boolean {
  const normalized = humanizeSegment(segment).replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
  return GENERIC_LIST_TITLES.has(normalized);
}

function sourceDirectories(source: string | undefined): string[] | undefined {
  if (!source || (!source.includes('/') && !source.includes('\\'))) return undefined;
  const parts = source.replaceAll('\\', '/').split('/');
  const file = parts.pop() ?? '';
  if (!file) return undefined;
  const root = parts.findIndex((part) => /^(docs|posts|weekly)$/i.test(part));
  const directories = parts.slice(root >= 0 ? root + 1 : 0).map(humanizeSegment).filter(Boolean);
  if (/^(?:index|_index)\.mdx?$/i.test(file)) {
    while (directories.length && isGenericSegment(directories[directories.length - 1])) directories.pop();
  }
  return directories;
}

function urlDirectories(url: string | undefined): string[] {
  if (!url) return [];
  let pathname = url;
  try {
    pathname = decodeURI(new URL(url, 'https://archive.invalid').pathname);
  } catch {
    return [];
  }
  const parts = pathname.split('/').filter(Boolean).map(humanizeSegment).filter(Boolean);
  if (/^(docs|posts|weekly)$/i.test(parts[0] ?? '')) parts.shift();
  while (parts.length && (isGenericSegment(parts[parts.length - 1]) || /(?:^|[-_])(?:overview|readme|index)$/i.test(parts[parts.length - 1]))) {
    parts.pop();
  }
  return parts;
}

function containsSegment(title: string, segment: string): boolean {
  const needle = segment.trim().toLowerCase();
  if (!needle) return false;
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^\\p{L}\\p{N}])${escaped}(?:$|[^\\p{L}\\p{N}])`, 'iu').test(title.trim());
}

/** List label for generic section titles. Article pages keep their own heading. */
export function listTitle(page: { title: string; source?: string; url?: string }): string {
  const title = page.title.trim();
  if (!title || !isGenericTitle(title)) return page.title;
  const directories = (sourceDirectories(page.source) ?? urlDirectories(page.url)).filter((segment) => !isGenericSegment(segment));
  const context = directories.slice(-2);
  if (!context.length || context.some((segment) => containsSegment(title, segment))) return page.title;
  return `${context.join(' / ')} ${title}`;
}
