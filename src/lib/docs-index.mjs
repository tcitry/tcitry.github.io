import { bookTitle, dateText, hasAuthoredHtml } from '../components/book/helpers.ts';
import { buildDocsNavigation, compareLegacyTitles, docsSectionRoot } from './docs-navigation.mjs';

export const DOCS_INDEX_HEADINGS = [
  { depth: 2, slug: 'recent', text: '最近更新' },
  { depth: 2, slug: 'topics', text: '专题导览' },
];

const RECENT_LIMIT = 10;
const TOPIC_PREVIEW_LIMIT = 3;
const ACTIVITY_MONTHS = 12;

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
 * Twelve UTC months ending at `now`, oldest first.
 * `published` is the frontmatter `date`. `updated` is a later `lastmod` day.
 * Both use the UTC calendar day `dateText` already shows on this landing,
 * so a publish is not counted again as an update.
 */
export function docsActivity(articles, now = new Date()) {
  const origin = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const points = [];
  for (let offset = ACTIVITY_MONTHS - 1; offset >= 0; offset -= 1) {
    const date = new Date(Date.UTC(origin.getUTCFullYear(), origin.getUTCMonth() - offset, 1));
    const key = date.toISOString().slice(0, 7);
    const month = date.getUTCMonth() + 1;
    const year = date.getUTCFullYear();
    points.push({
      key,
      label: `${month}月`,
      title: `${year}年${month}月`,
      published: 0,
      updated: 0,
    });
  }
  const byKey = new Map(points.map((point) => [point.key, point]));
  for (const article of Array.isArray(articles) ? articles : []) {
    const published = dateText(article?.date);
    const updated = dateText(article?.lastmod);
    const publishedPoint = published ? byKey.get(published.slice(0, 7)) : undefined;
    if (publishedPoint) publishedPoint.published += 1;
    if (published && updated > published) {
      const updatedPoint = byKey.get(updated.slice(0, 7));
      if (updatedPoint) updatedPoint.updated += 1;
    }
  }
  return points;
}

export function docsNewThisMonth(articles, now = new Date()) {
  const months = docsActivity([], now);
  const current = months[months.length - 1].key;
  return (Array.isArray(articles) ? articles : []).filter((article) => dateText(article?.date).startsWith(current)).length;
}

/**
 * Landing-page model for `/docs/`. Topic order is the sidebar order.
 * A doc is counted in the top-level section named by its public URL, so
 * `/docs/App/` and `/docs/Apple/` stay apart. A collapse-only folder is not
 * given an href; the title links to a handwritten overview or a real article.
 */
export function buildDocsIndex(pages, now = new Date()) {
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
  const activity = docsActivity(articles, now);
  return {
    docCount: articles.length,
    sectionCount: sectionNodes.length,
    newThisMonth: docsNewThisMonth(articles, now),
    updated: recent.find((item) => item.date)?.date || '',
    summary: docsIndexSummary(articles.length, sectionNodes.length, recent.find((item) => item.date)?.date || ''),
    activity,
    recent,
    topics,
    introHtml: root && hasAuthoredHtml(root.html) ? root.html : '',
  };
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

export function renderDocsIntro(html) {
  return html ? `<div class="docs-index__intro">${html}</div>` : '';
}

export function renderDocsTopics(topics) {
  return (Array.isArray(topics) ? topics : []).map(renderTopic).join('');
}

/** Screen-reader and no-JS companion for the area chart. Counts are our own integers. */
export function renderDocsActivityTable(activity) {
  const rows = (Array.isArray(activity) ? activity : []).map((point) => {
    const published = Number(point.published) || 0;
    const updated = Number(point.updated) || 0;
    return `<tr><th scope="row">${escapeHtml(point.title)}</th><td>${published}</td><td>${updated}</td></tr>`;
  }).join('');
  return `<table class="docs-index__activity-data"><thead><tr><th>月份</th><th>发表</th><th>更新</th></tr></thead><tbody>${rows}</tbody></table>`;
}
