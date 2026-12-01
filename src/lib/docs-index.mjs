import { bookTitle, dateText, hasAuthoredHtml } from '../components/book/helpers.ts';
import { buildDocsNavigation, compareLegacyTitles, docsSectionRoot } from './docs-navigation.mjs';

export const DOCS_INDEX_HEADINGS = [
  { depth: 2, slug: 'recent', text: '最近更新' },
  { depth: 2, slug: 'topics', text: '专题导览' },
];

const RECENT_LIMIT = 10;
const TOPIC_PREVIEW_LIMIT = 3;

/** The knowledge-base landing page exists only at the docs root. */
export function isDocsIndexPage(page) {
  return page?.url === '/docs/';
}

function stamp(value) {
  if (typeof value !== 'string' || !value || value.startsWith('0001')) return 0;
  const time = Date.parse(value);
  return Number.isFinite(time) && time > 0 ? time : 0;
}

function updatedValue(page) {
  if (stamp(page?.lastmod)) return page.lastmod;
  return typeof page?.date === 'string' ? page.date : '';
}

function updatedAt(page) {
  return stamp(updatedValue(page));
}

export function pageTitle(page) {
  const source = page?.params ? bookTitle(page) : page?.title;
  return String(source ?? '').replace(/\s+/g, ' ').trim();
}

/** Sidebar titles keep their quotes. The compact pill drops one wrapping pair. */
export function sectionPillLabel(title) {
  const trimmed = String(title ?? '').trim();
  const pairs = [['"', '"'], ["'", "'"], ['「', '」'], ['『', '』'], ['“', '”'], ['‘', '’']];
  for (const [open, close] of pairs) {
    if (trimmed.startsWith(open) && trimmed.endsWith(close) && trimmed.length > open.length + close.length) {
      return trimmed.slice(open.length, -close.length).trim() || trimmed;
    }
  }
  return trimmed;
}

function byUpdated(a, b) {
  return updatedAt(b) - updatedAt(a) || compareLegacyTitles(pageTitle(a), pageTitle(b)) || String(a.url).localeCompare(String(b.url));
}

/** A published article. Empty `_index` stubs are sections and never count. */
export function isDocsArticle(page) {
  if (!page || page.hidden || page.kind !== 'page') return false;
  if (typeof page.url !== 'string' || !page.url.startsWith('/docs/') || page.url === '/docs/') return false;
  return hasAuthoredHtml(page.html);
}

function isOverviewFile(source) {
  return /(?:^|\/)00-overview\.mdx?$/i.test(String(source || ''));
}

function authoredSection(page) {
  return Boolean(page && page.kind === 'section' && !page.hidden && hasAuthoredHtml(page.html));
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[char]));
}

function safeHref(url) {
  const href = String(url || '');
  if (href.startsWith('/') || href.startsWith('https://') || href.startsWith('http://')) return href;
  return '';
}

export function docsIndexSummary(docCount, sectionCount, updated) {
  const parts = [`共 ${docCount} 篇文档`, `${sectionCount} 个专题`];
  if (updated) parts.push(`最近更新 ${updated}`);
  return parts.join(' · ');
}

/**
 * Landing-page model for `/docs/`. Topic order is the sidebar order.
 * A doc is counted in the top-level section named by its public URL, so
 * `/docs/App/` and `/docs/Apple/` stay apart. A collapse-only folder is not
 * given an href; the title links to a handwritten overview or a real article.
 */
export function buildDocsIndex(pages) {
  const list = Array.isArray(pages) ? pages : [];
  const tree = buildDocsNavigation(list);
  const sectionNodes = tree.filter((node) => node.page.kind === 'section');
  const sectionByKey = new Map(sectionNodes.map((node) => [docsSectionRoot(node.page.url), node]));
  const articles = [];
  const treeSectionId = new Map();
  const seen = new Set();
  const walk = (node, top) => {
    const topNode = top || (node.page.kind === 'section' ? node : null);
    if (isDocsArticle(node.page) && !seen.has(node.page.id)) {
      seen.add(node.page.id);
      articles.push(node.page);
      if (topNode) treeSectionId.set(node.page.id, topNode.page.id);
    }
    for (const child of node.children) walk(child, topNode);
  };
  for (const node of tree) walk(node, null);

  const sectionFor = (article) => {
    const byUrl = sectionByKey.get(docsSectionRoot(article.url));
    if (byUrl) return byUrl;
    const id = treeSectionId.get(article.id);
    return sectionNodes.find((node) => node.page.id === id) || null;
  };
  const grouped = new Map(sectionNodes.map((node) => [node.page.id, []]));
  for (const article of articles) {
    const section = sectionFor(article);
    if (section) grouped.get(section.page.id).push(article);
  }

  const topics = sectionNodes.map((node) => {
    const sorted = grouped.get(node.page.id).slice().sort(byUpdated);
    const directOverview = node.children.map((child) => child.page).find((page) => isDocsArticle(page) && isOverviewFile(page.source));
    const overview = directOverview || (authoredSection(node.page) ? node.page : null);
    const href = safeHref(overview?.url || sorted[0]?.url);
    const picks = sorted.filter((page) => page.id !== overview?.id).slice(0, TOPIC_PREVIEW_LIMIT);
    return {
      id: node.page.id,
      title: pageTitle(node.page),
      href,
      count: sorted.length,
      overview: overview && safeHref(overview.url) ? { href: safeHref(overview.url) } : null,
      picks: picks.map((page) => ({ href: safeHref(page.url), title: pageTitle(page) })).filter((page) => page.href),
    };
  });

  const recent = articles.slice().sort(byUpdated).slice(0, RECENT_LIMIT).map((article) => {
    const section = sectionFor(article);
    return {
      href: safeHref(article.url),
      title: pageTitle(article),
      date: dateText(updatedValue(article)),
      section: section ? sectionPillLabel(pageTitle(section.page)) : '',
    };
  }).filter((item) => item.href);
  const root = list.find((page) => page?.url === '/docs/');
  return {
    docCount: articles.length,
    sectionCount: sectionNodes.length,
    updated: recent.find((item) => item.date)?.date || '',
    summary: docsIndexSummary(articles.length, sectionNodes.length, recent.find((item) => item.date)?.date || ''),
    recent,
    topics,
    introHtml: root && hasAuthoredHtml(root.html) ? root.html : '',
  };
}

function renderRecent(item) {
  const date = item.date ? `<time datetime="${escapeHtml(item.date)}">${escapeHtml(item.date)}</time>` : '';
  const pill = item.section ? `<span class="docs-index__section" data-docs-pill>${escapeHtml(item.section)}</span>` : '';
  return `<li>${date}<a href="${escapeHtml(item.href)}">${escapeHtml(item.title)}</a>${pill}</li>`;
}

function renderTopic(topic) {
  const title = escapeHtml(topic.title);
  const heading = topic.href ? `<a href="${escapeHtml(topic.href)}">${title}</a>` : title;
  const overview = topic.overview
    ? `<p class="docs-index__overview"><a href="${escapeHtml(topic.overview.href)}" data-docs-overview>概览</a></p>`
    : '';
  const picks = topic.picks.map((page) => `<li><a href="${escapeHtml(page.href)}">${escapeHtml(page.title)}</a></li>`).join('');
  return `<section class="docs-index__topic" data-docs-topic="${escapeHtml(topic.id)}">
    <div class="docs-index__topic-head"><h3>${heading}</h3><p class="docs-index__count" data-docs-count>${topic.count} 篇</p></div>
    ${overview}
    ${picks ? `<ul class="docs-index__picks">${picks}</ul>` : ''}
  </section>`;
}

export function renderDocsIndex(index) {
  const [recentHeading, topicsHeading] = DOCS_INDEX_HEADINGS;
  const recentBody = index.recent.length
    ? `<ol class="docs-index__recent" data-docs-recent>${index.recent.map(renderRecent).join('')}</ol>`
    : '<p class="docs-index__empty">暂无已发布文档</p>';
  const intro = index.introHtml ? `<div class="docs-index__intro">${index.introHtml}</div>` : '';
  return `<article class="markdown book-article docs-index" data-docs-index data-pagefind-body>
    <h1>Docs</h1>
    <p class="docs-index__summary" data-docs-index-summary>${escapeHtml(index.summary)}</p>
    ${intro}
    <div data-pagefind-ignore>
      <section aria-labelledby="${recentHeading.slug}">
        <h2 id="${recentHeading.slug}">${escapeHtml(recentHeading.text)}</h2>
        ${recentBody}
      </section>
      <section aria-labelledby="${topicsHeading.slug}">
        <h2 id="${topicsHeading.slug}">${escapeHtml(topicsHeading.text)}</h2>
        <div class="docs-index__topics" data-docs-topics>${index.topics.map(renderTopic).join('')}</div>
      </section>
    </div>
  </article>`;
}
