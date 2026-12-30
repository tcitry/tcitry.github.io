import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { parse } from 'parse5';
import { navigationHref } from '../src/components/book/helpers.ts';
import {
  DOCS_INDEX_HEADINGS,
  buildDocsIndex,
  isDocsArticle,
  isDocsIndexPage,
  renderDocsActivityTable,
  renderDocsIntro,
  sectionPillLabel,
} from '../src/lib/docs-index.mjs';

const page = (overrides = {}) => ({
  id: overrides.id || 'page',
  source: overrides.source || 'docs/note.md',
  url: '/docs/note/',
  title: 'Note',
  kind: 'page',
  section: 'docs',
  type: 'docs',
  layout: '',
  date: '2026-01-01T00:00:00.000Z',
  lastmod: '2026-01-01T00:00:00.000Z',
  description: '',
  summary: '',
  html: '<p>正文</p>',
  headings: [],
  tags: [],
  categories: [],
  aliases: [],
  weight: 0,
  hidden: false,
  collapse: true,
  toc: true,
  image: '',
  link: '',
  redirect: false,
  parent: '/docs/',
  wordCount: 2,
  params: {},
  ...overrides,
});

const section = (id, title, url, overrides = {}) => page({
  id, title, url, kind: 'section', html: '', source: `docs/${title}/_index.md`, collapse: true, ...overrides,
});

const text = (node) => (node.childNodes || []).map((child) => child.nodeName === '#text' ? child.value : text(child)).join('').replace(/\s+/g, ' ').trim();
function* walk(node) {
  yield node;
  for (const child of node.childNodes || []) yield* walk(child);
}

function fixture() {
  const cloudflare = section('cloudflare', 'Cloudflare', '/docs/Cloudflare/', { date: '2026-03-01T00:00:00.000Z' });
  const ai = section('ai', 'AI', '/docs/AI/', { date: '2026-02-01T00:00:00.000Z' });
  const linux = section('linux', '"Linux"', '/docs/%22Linux%22/', { source: 'docs/"Linux"/_index.md', date: '2026-01-01T00:00:00.000Z' });
  const history = section('history', '历史', '/docs/历史/', { source: 'docs/历史/_index.md', date: '2026-01-02T00:00:00.000Z' });
  const empty = section('empty', 'Empty', '/docs/Empty/');
  const app = section('app', 'App', '/docs/App/');
  const apple = section('apple', 'Apple', '/docs/Apple/');
  return [
    page({ id: 'root', source: 'docs/_index.md', url: '/docs/', kind: 'section', title: 'docs', html: '', parent: '/' }),
    cloudflare, ai, linux, history, empty, app, apple,
    page({ id: 'overview', source: 'docs/Cloudflare/00-overview.md', url: '/docs/Cloudflare/00-overview/', title: '文档导航', parent: '/docs/Cloudflare/', date: '2026-04-01T00:00:00.000Z', lastmod: '2026-04-01T00:00:00.000Z' }),
    page({ id: 'workers', source: 'docs/Cloudflare/Workers/runtime.md', url: '/docs/Cloudflare/workers-runtime/', title: 'Workers 运行时', parent: '/docs/Cloudflare/Workers/', date: '2026-05-01T00:00:00.000Z', lastmod: '2026-11-02T00:00:00.000Z' }),
    page({ id: 'rate', source: 'docs/Cloudflare/Workers/rate.md', url: '/docs/Cloudflare/rate-limiting/', title: 'Rate Limiting API', parent: '/docs/Cloudflare/Workers/', date: '2026-06-01T00:00:00.000Z', lastmod: '2026-11-20T00:00:00.000Z' }),
    page({ id: 'durable', source: 'docs/Cloudflare/durable.md', url: '/docs/Cloudflare/durable-objects/', title: 'Durable Objects 指南', parent: '/docs/Cloudflare/', date: '2026-07-01T00:00:00.000Z', lastmod: '2026-10-01T00:00:00.000Z' }),
    page({ id: 'workflows', source: 'docs/Cloudflare/workflows.md', url: '/docs/Cloudflare/workflows/', title: 'Workflows 指南', parent: '/docs/Cloudflare/', date: '2026-08-01T00:00:00.000Z', lastmod: '2026-09-01T00:00:00.000Z' }),
    page({ id: 'stub', source: 'docs/Cloudflare/Workers/_index.md', url: '/docs/Cloudflare/Workers/', kind: 'section', title: 'Workers', html: '', parent: '/docs/Cloudflare/' }),
    page({ id: 'blank', source: 'docs/Cloudflare/blank.md', url: '/docs/Cloudflare/blank/', title: 'Blank', html: '<p> &nbsp; </p>', parent: '/docs/Cloudflare/' }),
    page({ id: 'hidden-doc', source: 'docs/Cloudflare/hidden.md', url: '/docs/Cloudflare/hidden/', title: 'Hidden', hidden: true, parent: '/docs/Cloudflare/', lastmod: '2026-12-01T00:00:00.000Z' }),
    page({ id: 'ai-new', source: 'docs/AI/agents.md', url: '/docs/AI/agents/', title: 'Agent 运行时', parent: '/docs/AI/', date: '2026-01-01T00:00:00.000Z', lastmod: '2026-12-01T00:00:00.000Z' }),
    page({ id: 'ai-old', source: 'docs/AI/prompt.md', url: '/docs/AI/prompt/', title: 'Prompt', parent: '/docs/AI/', date: '2026-03-01T00:00:00.000Z', lastmod: '2026-03-01T00:00:00.000Z' }),
    page({ id: 'nested-overview', source: 'docs/AI/Skills/00-overview.md', url: '/docs/AI/Skills/00-overview/', title: 'Skills Overview', parent: '/docs/AI/Skills/', date: '2026-02-01T00:00:00.000Z', lastmod: '2026-08-01T00:00:00.000Z' }),
    page({ id: 'skills', source: 'docs/AI/Skills/_index.md', url: '/docs/AI/Skills/', kind: 'section', title: 'Skills', html: '', parent: '/docs/AI/' }),
    page({ id: 'linux-doc', source: 'docs/"Linux"/shell.md', url: '/docs/%22Linux%22/shell/', title: 'Shell 入门', parent: '/docs/%22Linux%22/', date: '2026-10-15T00:00:00.000Z', lastmod: '2026-10-15T00:00:00.000Z' }),
    page({ id: 'history-doc', source: 'docs/历史/ming.md', url: '/docs/历史/ming/', title: '明朝', parent: '/docs/历史/', date: '2025-01-01T00:00:00.000Z', lastmod: '2025-01-01T00:00:00.000Z' }),
    page({ id: 'app-notes', source: 'docs/App/notes.md', url: '/docs/App/notes/', title: 'Notes', parent: '/docs/App/', lastmod: '2026-02-02T00:00:00.000Z', date: '2026-02-02T00:00:00.000Z' }),
    page({ id: 'apple-tab', source: 'docs/Apple/SwiftUI/TabView.md', url: '/docs/Apple/SwiftUI/Layout/TabView/', title: 'TabView', parent: '/docs/Apple/', lastmod: '2026-02-03T00:00:00.000Z', date: '2026-02-03T00:00:00.000Z' }),
    page({ id: 'privacy', source: 'docs/Apple/OnceOne.md', url: '/docs/App/OnceOne-Privacy-Policy/', title: 'OnceOne', parent: '/docs/Apple/', lastmod: '2026-02-04T00:00:00.000Z', date: '2026-02-04T00:00:00.000Z' }),
    page({ id: 'relocated', source: 'docs/App/relocated.md', url: '/posts/relocated/', title: 'Relocated', parent: '/docs/App/', lastmod: '2026-12-15T00:00:00.000Z' }),
    page({ id: 'post', source: 'posts/hello.md', url: '/posts/hello/', title: 'Hello', section: 'posts', type: 'posts', parent: '/posts/' }),
  ];
}

test('the docs index is only the /docs/ root', () => {
  assert.equal(isDocsIndexPage({ url: '/docs/' }), true);
  assert.equal(isDocsIndexPage({ url: '/docs' }), false);
  assert.equal(isDocsIndexPage({ url: '/docs/AI/' }), false);
  assert.equal(isDocsIndexPage({ url: '/docs/AI/agents/' }), false);
  assert.equal(isDocsIndexPage({ url: '/' }), false);
  assert.equal(isDocsIndexPage(undefined), false);
});

test('published docs ignore empty indexes, whitespace, hidden pages and non-docs URLs', () => {
  const pages = fixture();
  assert.equal(isDocsArticle(pages.find((item) => item.id === 'stub')), false);
  assert.equal(isDocsArticle(pages.find((item) => item.id === 'blank')), false);
  assert.equal(isDocsArticle(pages.find((item) => item.id === 'hidden-doc')), false);
  assert.equal(isDocsArticle(pages.find((item) => item.id === 'relocated')), false);
  assert.equal(isDocsArticle(pages.find((item) => item.id === 'root')), false);
  assert.equal(isDocsArticle(pages.find((item) => item.id === 'workers')), true);
});

const december = new Date('2026-12-01T00:00:00.000Z');

test('/docs/ summarizes published docs, sections and the latest update', () => {
  const index = buildDocsIndex(fixture(), december);
  assert.equal(index.docCount, 13);
  assert.equal(index.sectionCount, 7);
  assert.equal(index.newThisMonth, 0);
  assert.equal(index.updated, '2026-12-01');
  assert.equal(index.summary, '共 13 篇文档 · 7 个专题 · 最近更新 2026-12-01');
  assert.deepEqual(index.topics.map((topic) => topic.title), ['AI', 'App', 'Apple', 'Cloudflare', 'Empty', '"Linux"', '历史']);
  assert.deepEqual(index.activity.map((point) => [point.key, point.label, point.published, point.updated]), [
    ['2026-01', '1月', 1, 0],
    ['2026-02', '2月', 4, 0],
    ['2026-03', '3月', 1, 0],
    ['2026-04', '4月', 1, 0],
    ['2026-05', '5月', 1, 0],
    ['2026-06', '6月', 1, 0],
    ['2026-07', '7月', 1, 0],
    ['2026-08', '8月', 1, 1],
    ['2026-09', '9月', 0, 1],
    ['2026-10', '10月', 1, 1],
    ['2026-11', '11月', 0, 2],
    ['2026-12', '12月', 0, 1],
  ]);
});

test('corpus metrics cover words, the last 30 days, topics, tags and yearly totals', () => {
  const root = page({ id: 'root', source: 'docs/_index.md', url: '/docs/', kind: 'section', html: '', parent: '/' });
  const ai = section('ai', 'AI', '/docs/AI/');
  const cloud = section('cloud', 'Cloudflare', '/docs/Cloudflare/');
  const index = buildDocsIndex([
    root, ai, cloud,
    page({ id: 'long', source: 'docs/AI/long.md', url: '/docs/AI/long/', title: '长文', parent: '/docs/AI/', tags: ['Agent', '测试'], wordCount: 2400, date: '2026-12-10T00:00:00.000Z', lastmod: '2026-12-10T00:00:00.000Z' }),
    page({ id: 'edit', source: 'docs/AI/edit.md', url: '/docs/AI/edit/', title: '旧文', parent: '/docs/AI/', tags: ['Agent'], wordCount: 800, date: '2024-02-01T00:00:00.000Z', lastmod: '2026-11-20T00:00:00.000Z' }),
    page({ id: 'note', source: 'docs/Cloudflare/note.md', url: '/docs/Cloudflare/note/', title: '笔记', parent: '/docs/Cloudflare/', tags: ['边缘'], wordCount: 400, date: '2026-11-01T00:00:00.000Z', lastmod: '2026-11-01T00:00:00.000Z' }),
  ], new Date('2026-12-15T00:00:00.000Z'));
  assert.equal(index.wordCount, 3600);
  assert.equal(index.readingMinutes, 9);
  assert.equal(index.newThisMonth, 1);
  assert.equal(index.previousMonth, 1);
  assert.equal(index.recent30, 1);
  assert.equal(index.previous30, 1);
  assert.equal(index.series.months24.length, 24);
  assert.equal(index.series.years.find((year) => year.key === '2024').published, 1);
  assert.equal(index.series.years.find((year) => year.key === '2026').cumulative, 3);
  const aiTopic = index.topics.find((topic) => topic.title === 'AI');
  assert.equal(aiTopic.words, 3200);
  assert.equal(aiTopic.updated, '2026-12-10');
  assert.deepEqual(index.tags.map((tag) => [tag.name, tag.count]), [['Agent', 2], ['测试', 1], ['边缘', 1]]);
  assert.equal(index.entries.find((entry) => entry.title === '长文').minutes, 6);
  assert.equal(index.activity.find((point) => point.key === '2026-12').cumulative, 3);
});

test('this month counts publication dates, and a later edit is a separate update', () => {
  const root = page({ id: 'root', source: 'docs/_index.md', url: '/docs/', kind: 'section', html: '', parent: '/' });
  const ai = section('ai', 'AI', '/docs/AI/');
  const fresh = page({ id: 'fresh', source: 'docs/AI/fresh.md', url: '/docs/AI/fresh/', title: '本月新文', parent: '/docs/AI/', date: '2026-12-02T00:00:00.000Z', lastmod: '2026-12-20T00:00:00.000Z' });
  const sameDay = page({ id: 'same', source: 'docs/AI/same.md', url: '/docs/AI/same/', title: '同日', parent: '/docs/AI/', date: '2026-12-03T00:00:00.000Z', lastmod: '2026-12-03T08:00:00.000Z' });
  const shifted = page({ id: 'shifted', source: 'docs/AI/shifted.md', url: '/docs/AI/shifted/', title: '时区', parent: '/docs/AI/', date: '2026-12-01T00:30:00+08:00', lastmod: '2026-12-01T00:30:00+08:00' });
  const index = buildDocsIndex([root, ai, fresh, sameDay, shifted], new Date('2026-12-15T00:00:00.000Z'));
  assert.equal(index.newThisMonth, 2);
  const decemberPoint = index.activity.find((point) => point.key === '2026-12');
  const novemberPoint = index.activity.find((point) => point.key === '2026-11');
  assert.deepEqual([decemberPoint.published, decemberPoint.updated], [2, 1]);
  assert.equal(novemberPoint.published, 1);
  assert.equal(index.activity[0].key, '2026-01');
  assert.equal(index.activity[0].label, '1月');
  assert.equal(index.activity[0].title, '2026年1月');
  const earlier = buildDocsIndex([root, ai, fresh], new Date('2026-11-30T00:00:00.000Z'));
  assert.equal(earlier.newThisMonth, 0);
  assert.equal(earlier.activity[0].key, '2025-12');
  assert.equal(earlier.activity[0].label, '12月');
  assert.equal(earlier.activity[0].title, '2025年12月');
  assert.equal(earlier.activity.find((point) => point.key === '2026-01').label, '1月');
});

test('recent docs are the latest ten articles with a section pill', () => {
  const extra = Array.from({ length: 8 }, (_, number) => page({
    id: `extra-${number}`,
    source: `docs/AI/extra-${number}.md`,
    url: `/docs/AI/extra-${number}/`,
    title: `Extra ${number}`,
    parent: '/docs/AI/',
    date: `2024-01-${String(number + 1).padStart(2, '0')}T00:00:00.000Z`,
    lastmod: `2024-01-${String(number + 1).padStart(2, '0')}T00:00:00.000Z`,
  }));
  const index = buildDocsIndex([...fixture(), ...extra]);
  assert.equal(index.recent.length, 10);
  assert.deepEqual(index.recent.slice(0, 3).map((item) => [item.date, item.title, item.section]), [
    ['2026-12-01', 'Agent 运行时', 'AI'],
    ['2026-11-20', 'Rate Limiting API', 'Cloudflare'],
    ['2026-11-02', 'Workers 运行时', 'Cloudflare'],
  ]);
  assert.equal(index.recent.some((item) => item.title === 'Hidden' || item.title === 'Blank' || item.title === 'Workers'), false);
  assert.equal(index.recent.find((item) => item.title === 'Shell 入门').section, 'Linux');
  assert.equal(sectionPillLabel('"Linux"'), 'Linux');
  assert.equal(sectionPillLabel(' 「Docker」'), 'Docker');
  assert.equal(sectionPillLabel('C/C++'), 'C/C++');
});

test('equal update times keep ASCII titles ahead of Han titles', () => {
  const index = buildDocsIndex([
    page({ id: 'root', source: 'docs/_index.md', url: '/docs/', kind: 'section', html: '', parent: '/' }),
    section('ai', 'AI', '/docs/AI/'),
    page({ id: 'han', source: 'docs/AI/分治.md', url: '/docs/AI/fen/', title: '分治策略', parent: '/docs/AI/', date: '2026-05-01T00:00:00.000Z', lastmod: '2026-05-01T00:00:00.000Z' }),
    page({ id: 'ascii', source: 'docs/AI/bfs.md', url: '/docs/AI/bfs/', title: 'BFS 和 DFS', parent: '/docs/AI/', date: '2026-05-01T00:00:00.000Z', lastmod: '2026-05-01T00:00:00.000Z' }),
  ]);
  assert.deepEqual(index.recent.map((item) => item.title), ['BFS 和 DFS', '分治策略']);
});

test('an authored section index stays linked in the sidebar, and a collapse-only folder does not', () => {
  const written = section('convex', 'Convex', '/docs/Convex/', { html: '<p>这一节介绍 Convex。</p>' });
  const folder = section('bare', 'Bare', '/docs/Bare/');
  assert.equal(navigationHref(folder), undefined);
  assert.equal(navigationHref(written), '/docs/Convex/');
});

test('App and Apple stay on the public URL boundary', () => {
  const index = buildDocsIndex(fixture());
  const titlesIn = (name) => index.entries.filter((entry) => entry.section === name).map((entry) => entry.title).sort();
  assert.deepEqual(titlesIn('App'), ['Notes', 'OnceOne']);
  assert.deepEqual(titlesIn('Apple'), ['TabView']);
  assert.equal(index.topics.find((topic) => topic.title === 'App').count, 2);
  assert.equal(index.topics.find((topic) => topic.title === 'Apple').count, 1);
  assert.equal(index.recent.find((item) => item.title === 'OnceOne').section, 'App');
  assert.equal(index.entries.find((item) => item.title === 'TabView').section, 'Apple');
});

test('an update date wins over the original publication date', () => {
  const index = buildDocsIndex([
    page({ id: 'root', source: 'docs/_index.md', url: '/docs/', kind: 'section', html: '', parent: '/' }),
    section('ai', 'AI', '/docs/AI/'),
    page({ id: 'edited', source: 'docs/AI/old.md', url: '/docs/AI/old/', title: '旧文新改', parent: '/docs/AI/', date: '2024-02-01T00:00:00.000Z', lastmod: '2026-12-01T00:00:00.000Z' }),
    page({ id: 'fresh', source: 'docs/AI/new.md', url: '/docs/AI/new/', title: '新发表', parent: '/docs/AI/', date: '2026-06-01T00:00:00.000Z', lastmod: '2026-06-01T00:00:00.000Z' }),
  ]);
  assert.deepEqual(index.recent.map((item) => [item.date, item.title]), [
    ['2026-12-01', '旧文新改'],
    ['2026-06-01', '新发表'],
  ]);
});

test('a hidden activity table lists publish and update counts', () => {
  const index = buildDocsIndex(fixture(), december);
  const html = renderDocsActivityTable(index.activity);
  assert.doesNotMatch(html, /data-docs-topics|data-docs-overview|专题导览/);
  const tree = [...walk(parse(html))];
  const table = tree.find((node) => node.tagName === 'table');
  const row = [...walk(table)].find((node) => node.tagName === 'tr' && text(node).includes('2026年12月'));
  const cells = (row.childNodes || []).filter((node) => node.tagName === 'th' || node.tagName === 'td').map(text);
  assert.deepEqual(cells, ['2026年12月', '0', '1']);
  const headers = [...walk(table)].filter((node) => node.tagName === 'th').map(text);
  assert.deepEqual(headers.slice(0, 3), ['月份', '发表', '更新']);
});

test('a handwritten root intro is kept', () => {
  const index = buildDocsIndex([
    page({ id: 'root', source: 'docs/_index.md', url: '/docs/', kind: 'section', title: 'docs', html: '<p>欢迎来到文档。</p>', parent: '/' }),
    section('ai', 'AI', '/docs/AI/'),
    page({ id: 'unsafe', source: 'docs/AI/unsafe.md', url: '/docs/AI/unsafe/', title: '<img alt="x">', parent: '/docs/AI/' }),
  ]);
  const html = renderDocsIntro(index.introHtml);
  assert.match(html, /<p>欢迎来到文档。<\/p>/);
  assert.doesNotMatch(html, /专题导览|docs-index__topics/);
  assert.equal(index.topics.some((topic) => topic.href || topic.overview || topic.picks), false);
});

test('the root page is the only docs index and collapse-only folders stay unlinkable', () => {
  const content = readFileSync(new URL('../src/components/book/PageContent.astro', import.meta.url), 'utf8');
  const toc = readFileSync(new URL('../src/components/book/PageToc.astro', import.meta.url), 'utf8');
  const layout = readFileSync(new URL('../src/layouts/BookLayout.astro', import.meta.url), 'utf8');
  const prepare = readFileSync(new URL('../scripts/prepare-content.mjs', import.meta.url), 'utf8');
  const landing = readFileSync(new URL('../src/components/book/DocsIndex.astro', import.meta.url), 'utf8');
  const explorer = readFileSync(new URL('../src/components/book/DocsExplorer.tsx', import.meta.url), 'utf8');
  const styles = readFileSync(new URL('../src/components/book/docs-index.css', import.meta.url), 'utf8');
  const insights = readFileSync(new URL('../src/components/book/docs-insights.css', import.meta.url), 'utf8');
  assert.match(content, /isDocsIndexPage\(page\) \? <DocsIndex pages=\{allPages\} \/>/);
  assert.match(landing, /<DocsKpis/);
  assert.match(landing, /<DocsExplorer client:load/);
  assert.match(explorer, /<h2 id="recent">最近更新<\/h2>/);
  assert.doesNotMatch(explorer, /专题导览/);
  const timeline = readFileSync(new URL('../src/components/book/Timeline.astro', import.meta.url), 'utf8');
  assert.match(timeline, /<TimelineAgenda client:load/);
  assert.match(timeline, /buildTimelineAgenda/);
  assert.doesNotMatch(landing, /专题导览|renderDocsTopics|docs-index__topics/);
  assert.doesNotMatch(styles, /docs-index__topics|docs-index__topic\b|docs-index__overview|docs-index__picks/);
  assert.match(styles, /\.docs-index__empty/);
  assert.match(styles, /\.docs-index \.kpi__value[\s\S]*margin-inline:\s*0/);
  assert.match(styles, /font-variant-numeric:\s*tabular-nums/);
  assert.match(styles, /\.docs-index \.kpi__content[\s\S]*flex:\s*none/);
  assert.match(styles, /\.docs-index \.kpi__content[\s\S]*align-items:\s*start/);
  assert.match(styles, /\.docs-index \.kpi__header[\s\S]*min-height:\s*1\.25rem/);
  assert.match(styles, /grid-template-columns:\s*repeat\(4,\s*minmax\(0,\s*1fr\)\)/);
  assert.match(styles, /@container \(max-width: 36rem\)/);
  assert.match(readFileSync(new URL('../src/components/book/DocsKpis.tsx', import.meta.url), 'utf8'), /本月新发/);
  assert.doesNotMatch(styles, /docs-index__recent|--timeline-marker-size|\.timeline__(?:marker|connector|item)\b|--timeline-(?:marker|connector|item)(?:-size)?\s*:/);
  assert.match(styles, /--default-soft:/);
  assert.doesNotMatch(landing, /file-tree|kanban/);
  assert.match(insights, /@heroui-pro\/react\/css\/components\/kpi\.css/);
  assert.match(insights, /@heroui-pro\/react\/css\/components\/area-chart\.css/);
  assert.match(insights, /@heroui-pro\/react\/css\/components\/timeline\.css/);
  assert.doesNotMatch(insights, /@import "@heroui-pro\/react\/css";/);
  assert.match(content, /page\.section !== 'docs'/);
  assert.doesNotMatch(content, /data-docs-folder-index/);
  assert.match(toc, /isDocsIndexPage\(page\) \? <nav id="TableOfContents" data-docs-index-toc>/);
  assert.match(toc, /headingTree\(DOCS_INDEX_HEADINGS\)/);
  assert.doesNotMatch(toc.slice(0, toc.indexOf('isDocsIndexPage(page)')), /data-docs-index-toc/);
  assert.match(layout, /toc: isDocsIndexPage\(page\) \|\| page\.toc/);
  assert.match(layout, /navigation=\{\[docsLink, \.\.\.toNavigation\(docsTreeForPage\(page\)\)\]\}/);
  assert.doesNotMatch(prepare, /missingDocsSectionDirectories/);
  assert.match(prepare, /no synthetic overview route/);
  assert.deepEqual(DOCS_INDEX_HEADINGS.map((heading) => heading.slug), ['recent']);
  const empty = section('folder', 'Folder', '/docs/folder/');
  assert.equal(navigationHref(empty), undefined);
  assert.equal(isDocsIndexPage(empty), false);
});
