import { articleMarkdown } from './ai-search-corpus.mjs';
import { context7AskSearchSection } from '../../src/lib/context7-ask.mjs';
import { markdownNotFoundDocument, markdownPathnames } from '../../src/lib/markdown-routes.mjs';
import { isEmptyDocsSectionShell } from '../../src/lib/docs-section-shells.mjs';
import { publicURL } from '../../src/lib/public-url.mjs';

const SITE_TITLE = "LYon's Blog";
const DENIED_SEGMENT = /^(?:private|draft|drafts|admin|admins)$/i;

function oneLine(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function parameter(page, name) {
  return Object.entries(page?.params ?? {}).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
}

function enabled(value) {
  return value === true || typeof value === 'string' && value.trim().toLowerCase() === 'true';
}

function segments(value) {
  return String(value ?? '').split('/').filter(Boolean).map((part) => {
    try { return decodeURIComponent(part); }
    catch { return part; }
  });
}

/** Published public pages only. Drafts, hidden pages, redirects, and private or admin paths stay out. */
export function isAgentPublicPage(page) {
  if (!page || typeof page.url !== 'string' || !page.url.startsWith('/') || page.url.startsWith('//')) return false;
  if (!['home', 'section', 'page'].includes(page.kind)) return false;
  if (/\/page\/\d+\/$/.test(page.url) || page.url.startsWith('/email/')) return false;
  if (page.type === 'reader' || page.type === 'admin') return false;
  if (page.hidden === true || page.redirect === true) return false;
  if (enabled(parameter(page, 'draft')) || enabled(parameter(page, 'bookHidden'))) return false;
  if (segments(page.url).some((part) => DENIED_SEGMENT.test(part))) return false;
  if (segments(page.source).some((part) => DENIED_SEGMENT.test(part))) return false;
  // Empty docs `_index` shells are thin H1 pages. Keep them out of llms.txt and `.md`.
  if (isEmptyDocsSectionShell(page)) return false;
  return true;
}

const GROUPS = [
  { title: 'Docs', test: (page) => page.type === 'docs' || page.section === 'docs' || page.url.startsWith('/docs/') },
  { title: 'Posts', test: (page) => page.type === 'posts' || page.section === 'posts' || page.url.startsWith('/posts/') },
  { title: 'Weekly', test: (page) => page.type === 'weekly' || page.section === 'weekly' || page.url.startsWith('/weekly/') },
  { title: 'Links', test: (page) => page.type === 'links' || page.section === 'links' || page.url.startsWith('/links/') },
];

function groupPages(pages) {
  const buckets = new Map(GROUPS.map((group) => [group.title, []]));
  const site = [];
  for (const page of pages) {
    const group = GROUPS.find((item) => item.test(page));
    if (group) buckets.get(group.title).push(page);
    else site.push(page);
  }
  return [...GROUPS.map((group) => ({ title: group.title, pages: buckets.get(group.title) })), { title: 'Site', pages: site }]
    .filter((group) => group.pages.length);
}

function siteSummary(pages) {
  const home = pages.find((page) => page.url === '/' || page.kind === 'home');
  return oneLine(home?.description || home?.summary) || '算法、编程、技术笔记与个人记录。';
}

function linkLabel(title) {
  return oneLine(title).replace(/\\/g, '\\\\').replace(/\[/g, '\\[').replace(/\]/g, '\\]') || 'Untitled';
}

function linkLine(page, full) {
  const line = `- [${linkLabel(page.title)}](${publicURL(page.url)})`;
  if (!full) return line;
  const summary = oneLine(page.summary || page.description);
  const markdown = publicURL(markdownPathnames(page.url)[0]);
  return summary ? `${line}: ${summary}\n  Markdown: ${markdown}` : `${line}\n  Markdown: ${markdown}`;
}

/** Concise index, or the fuller listing with summaries and Markdown URLs. */
export function renderLlmsText(pages, { full = false } = {}) {
  const published = pages.filter(isAgentPublicPage).sort((left, right) => left.url.localeCompare(right.url));
  const lines = [`# ${SITE_TITLE}`, '', `> ${siteSummary(published)}`, '', context7AskSearchSection().trimEnd(), ''];
  for (const group of groupPages(published)) {
    lines.push(`## ${group.title}`, '');
    for (const page of group.pages) lines.push(linkLine(page, full));
    lines.push('');
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

export function renderPageMarkdown(page) {
  const title = oneLine(page.title) || 'Untitled';
  const body = typeof page.html === 'string' && page.html.trim()
    ? articleMarkdown(page.html, publicURL(page.url)).trim()
    : '';
  const parts = [context7AskSearchSection({ pageIndex: true }).trimEnd(), '', `# ${title}`];
  if (body) parts.push('', body);
  else if (oneLine(page.summary || page.description)) parts.push('', oneLine(page.summary || page.description));
  return `${parts.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
}

/** Build outputs for `/llms.txt`, `/llms-full.txt`, the Markdown 404, and each public page. */
export function agentMarkdownDocuments(pages) {
  const published = pages.filter(isAgentPublicPage);
  const documents = [
    { path: '/llms.txt', body: renderLlmsText(pages) },
    { path: '/llms-full.txt', body: renderLlmsText(pages, { full: true }) },
    { path: '/404.md', body: markdownNotFoundDocument() },
  ];
  const seen = new Set(documents.map((document) => document.path));
  for (const page of published) {
    const body = renderPageMarkdown(page);
    for (const path of markdownPathnames(page.url)) {
      if (seen.has(path)) throw new Error(`Duplicate agent Markdown path: ${path}`);
      seen.add(path);
      documents.push({ path, body });
    }
  }
  return documents;
}
