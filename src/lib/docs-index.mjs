import { bookTitle, dateText, hasAuthoredHtml } from '../components/book/helpers.ts';
import { buildDocsNavigation, compareLegacyTitles, docsSectionRoot } from './docs-navigation.mjs';
import { readingMinutes } from './reading-time.mjs';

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

function clock(now) {
  return now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
}

function calendarDay(value) {
  return dateText(typeof value === 'string' ? value : '');
}

export function wordsOf(article) {
  const count = Number(article?.wordCount);
  return Number.isFinite(count) && count > 0 ? Math.round(count) : 0;
}

export function formatWords(count) {
  const value = Math.max(0, Math.round(Number(count) || 0));
  if (value >= 10000) {
    const wan = Math.round(value / 1000) / 10;
    return `${wan} 万字`;
  }
  return `${value} 字`;
}

export function formatReading(count) {
  const minutes = readingMinutes(count);
  if (minutes < 60) return minutes ? `约 ${minutes} 分钟` : '不足 1 分钟';
  const hours = Math.round(minutes / 6) / 10;
  return `约 ${hours} 小时`;
}

function shiftDays(day, delta) {
  return new Date(Date.parse(`${day}T00:00:00.000Z`) + delta * 86400000).toISOString().slice(0, 10);
}

function monthPoint(year, month) {
  const key = `${year}-${String(month).padStart(2, '0')}`;
  return { key, label: `${month}月`, title: `${year}年${month}月`, published: 0, updated: 0, words: 0, cumulative: 0, cumulativeWords: 0 };
}

function monthRange(startKey, endKey) {
  const [startYear, startMonth] = startKey.split('-').map(Number);
  const [endYear, endMonth] = endKey.split('-').map(Number);
  const points = [];
  let year = startYear;
  let month = startMonth;
  while (year < endYear || (year === endYear && month <= endMonth)) {
    points.push(monthPoint(year, month));
    month += 1;
    if (month > 12) { month = 1; year += 1; }
  }
  return points;
}

function endingMonths(now, count) {
  const origin = clock(now);
  const end = new Date(Date.UTC(origin.getUTCFullYear(), origin.getUTCMonth(), 1));
  const start = new Date(Date.UTC(origin.getUTCFullYear(), origin.getUTCMonth() - (count - 1), 1));
  return monthRange(start.toISOString().slice(0, 7), end.toISOString().slice(0, 7));
}

function articleFacts(articles) {
  return (Array.isArray(articles) ? articles : []).map((article) => ({
    article,
    published: calendarDay(article?.date),
    updated: calendarDay(article?.lastmod),
    words: wordsOf(article),
  }));
}

/**
 * Monthly publish/update series ending at `now`, oldest first.
 * `published` follows frontmatter `date`. `updated` is a later `lastmod` day.
 * Both use the UTC calendar day `dateText` already shows on this landing.
 * Cumulative totals include articles published before the window.
 */
export function docsActivity(articles, now = new Date(), months = ACTIVITY_MONTHS) {
  const series = docsSeries(articles, now);
  if (months >= 24) return series.months24;
  return series.months12;
}

export function docsSeries(articles, now = new Date()) {
  const origin = clock(now);
  const endKey = origin.toISOString().slice(0, 7);
  const facts = articleFacts(articles);
  const publishedMonths = facts.map((fact) => fact.published.slice(0, 7)).filter(Boolean).sort();
  const startKey = publishedMonths[0] && publishedMonths[0] < endKey ? publishedMonths[0] : endKey;
  const full = monthRange(startKey, endKey);
  const byKey = new Map(full.map((point) => [point.key, point]));
  for (const fact of facts) {
    const publishedPoint = fact.published ? byKey.get(fact.published.slice(0, 7)) : undefined;
    if (publishedPoint) {
      publishedPoint.published += 1;
      publishedPoint.words += fact.words;
    }
    if (fact.published && fact.updated > fact.published) {
      const updatedPoint = byKey.get(fact.updated.slice(0, 7));
      if (updatedPoint) updatedPoint.updated += 1;
    }
  }
  let cumulative = 0;
  let cumulativeWords = 0;
  for (const point of full) {
    cumulative += point.published;
    cumulativeWords += point.words;
    point.cumulative = cumulative;
    point.cumulativeWords = cumulativeWords;
  }
  const pad = (count) => {
    const slots = endingMonths(origin, count);
    return slots.map((slot) => {
      const found = byKey.get(slot.key);
      if (found) return found;
      const earlier = [...full].reverse().find((point) => point.key < slot.key);
      return { ...slot, cumulative: earlier?.cumulative || 0, cumulativeWords: earlier?.cumulativeWords || 0 };
    });
  };
  const years = [];
  for (const point of full) {
    const key = point.key.slice(0, 4);
    let row = years[years.length - 1];
    if (!row || row.key !== key) {
      row = { key, label: key, title: `${key}年`, published: 0, updated: 0, words: 0, cumulative: 0, cumulativeWords: 0 };
      years.push(row);
    }
    row.published += point.published;
    row.updated += point.updated;
    row.words += point.words;
    row.cumulative = point.cumulative;
    row.cumulativeWords = point.cumulativeWords;
  }
  return { months12: pad(12), months24: pad(24), years, months: full };
}

export function docsNewThisMonth(articles, now = new Date()) {
  const current = endingMonths(now, 1)[0].key;
  return articleFacts(articles).filter((fact) => fact.published.startsWith(current)).length;
}

function publishedBetween(facts, start, end) {
  return facts.filter((fact) => fact.published && fact.published >= start && fact.published <= end).length;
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
    const topicWords = sorted.reduce((sum, page) => sum + wordsOf(page), 0);
    return {
      id: node.page.id,
      title: pageTitle(node.page),
      href,
      count: sorted.length,
      words: topicWords,
      updated: sorted[0] ? dateText(updatedValue(sorted[0])) : '',
      overview: overview && safeHref(overview.url) ? { href: safeHref(overview.url) } : null,
      picks: picks.map((page) => ({ href: safeHref(page.url), title: pageTitle(page) })).filter((page) => page.href),
    };
  });

  const entries = articles.slice().sort(byUpdated).map((article) => {
    const section = sectionFor(article);
    const words = wordsOf(article);
    return {
      href: safeHref(article.url),
      title: pageTitle(article),
      date: dateText(updatedValue(article)),
      section: section ? sectionPillLabel(pageTitle(section.page)) : '',
      sectionId: section?.page.id || '',
      words,
      minutes: readingMinutes(words),
      tags: [...new Set((Array.isArray(article.tags) ? article.tags : []).map((tag) => String(tag).trim()).filter(Boolean))],
    };
  }).filter((item) => item.href);
  const recent = entries.slice(0, RECENT_LIMIT);
  const tags = [...entries.reduce((map, entry) => {
    for (const name of entry.tags) {
      const row = map.get(name) || { name, count: 0, words: 0 };
      row.count += 1;
      row.words += entry.words;
      map.set(name, row);
    }
    return map;
  }, new Map()).values()].sort((a, b) => b.count - a.count || b.words - a.words || a.name.localeCompare(b.name, 'zh-CN')).slice(0, 8);
  const root = list.find((page) => page?.url === '/docs/');
  const series = docsSeries(articles, now);
  const facts = articleFacts(articles);
  const today = clock(now).toISOString().slice(0, 10);
  const wordCount = facts.reduce((sum, fact) => sum + fact.words, 0);
  return {
    docCount: articles.length,
    sectionCount: sectionNodes.length,
    wordCount,
    readingMinutes: readingMinutes(wordCount),
    newThisMonth: docsNewThisMonth(articles, now),
    previousMonth: series.months12[series.months12.length - 2]?.published || 0,
    recent30: publishedBetween(facts, shiftDays(today, -29), today),
    previous30: publishedBetween(facts, shiftDays(today, -59), shiftDays(today, -30)),
    updated: recent.find((item) => item.date)?.date || '',
    summary: docsIndexSummary(articles.length, sectionNodes.length, recent.find((item) => item.date)?.date || ''),
    activity: series.months12,
    series: { months12: series.months12, months24: series.months24, years: series.years },
    recent,
    entries,
    tags,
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
