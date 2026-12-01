import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { docsRelatedFooter, headTitle } from '../src/components/book/helpers.ts';

const page = (overrides = {}) => ({
  id: 'page',
  source: 'docs/SwiftUI/View/rounded-rectangle.md',
  url: '/docs/SwiftUI/View/rounded-rectangle/',
  title: 'RoundedRectangle — SwiftUI 圆角矩形用法',
  kind: 'page',
  section: 'docs',
  type: 'docs',
  layout: '',
  date: '2026-01-01',
  lastmod: '2026-01-01',
  description: '',
  summary: '',
  html: '<p>body</p>',
  headings: [],
  tags: [],
  categories: [],
  aliases: [],
  weight: 0,
  hidden: false,
  collapse: false,
  toc: true,
  image: '',
  link: '',
  redirect: false,
  parent: '',
  wordCount: 1,
  params: {},
  ...overrides,
});

test('normal docs titles lead with the article title', () => {
  const titled = headTitle(page());
  assert.equal(titled, 'RoundedRectangle — SwiftUI 圆角矩形用法 — View');
  assert.equal(titled.startsWith('RoundedRectangle'), true);
  assert.equal(titled.includes("LYon's Blog"), false);
  assert.equal(titled.includes(' — — '), false);
});

test('generic overview and index titles keep the directory prefix', () => {
  assert.equal(headTitle(page({ title: 'Overview', source: 'docs/SwiftUI/View/00-overview.md' })), 'View — Overview');
  assert.equal(headTitle(page({ title: 'overview' })), 'View — overview');
  assert.equal(headTitle(page({ title: '  Overview  ' })), 'View — Overview');
  assert.equal(headTitle(page({ title: '文档导航', source: 'docs/Cloudflare/00-overview.md' })), 'Cloudflare — 文档导航');
  assert.equal(headTitle(page({ title: 'Index', source: 'docs/Agents/index.md' })), 'Agents — Index');
  assert.equal(headTitle(page({ title: 'INDEX', source: 'docs/Agents/INDEX.md' })), 'Agents — INDEX');
  assert.equal(headTitle(page({ title: '目录', source: 'docs/历史/目录.md' })), '历史 — 目录');
  assert.equal(headTitle(page({ title: '概览', source: 'docs/Linux/概览.md' })), 'Linux — 概览');
  assert.equal(headTitle(page({ title: '总览', source: 'docs/Linux/总览.md' })), 'Linux — 总览');
  assert.equal(headTitle(page({ title: 'README', source: 'docs/Linux/README.md' })), 'Linux — README');
  assert.equal(headTitle(page({ title: 'readme', source: 'docs/Linux/readme.md' })), 'Linux — readme');
});

test('a title that already names the directory is not repeated', () => {
  assert.equal(headTitle(page({ title: 'SwiftUI View 圆角矩形' })), 'SwiftUI View 圆角矩形');
  assert.equal(headTitle(page({ title: 'swiftui view 的用法' })), 'swiftui view 的用法');
  assert.equal(headTitle(page({ title: 'Preview', source: 'docs/SwiftUI/View/preview.md' })), 'Preview — View');
  assert.equal(headTitle(page({ title: '明朝的开国皇帝', source: 'docs/历史/明朝/founder.md' })), '明朝的开国皇帝');
});

test('non-docs pages, weekly pages and docs sections keep their existing titles', () => {
  assert.equal(headTitle(page({ type: 'posts', title: '一篇随笔', source: 'posts/2026/note.md' })), '一篇随笔');
  assert.equal(headTitle(page({ type: 'about', title: 'About', source: 'about/_index.md', params: { linkTitle: '关于' } })), '关于');
  assert.equal(headTitle(page({ type: 'weekly', kind: 'page', title: '本周', source: 'weekly/2026/001.md' })), '001 本周');
  assert.equal(headTitle(page({ type: 'weekly', kind: 'section', title: 'Ignored', source: 'weekly/2026/_index.md' })), '2026');
  assert.equal(headTitle(page({ kind: 'section', title: 'Ignored', source: 'docs/Cloudflare/_index.md' })), 'Cloudflare');
  assert.equal(headTitle(page({ title: '', source: 'docs/SwiftUI/View/rounded.md' })), 'Rounded');
});

const article = (id, title, url, overrides = {}) => ({
  page: page({ id, title, url, kind: 'page', collapse: false, ...overrides }),
  children: [],
});
const section = (id, title, url, children) => ({
  page: page({ id, title, url, kind: 'section', html: '', collapse: true }),
  children,
});

const overview = article('cf-overview', '文档导航', '/docs/Cloudflare/00-overview/', { source: 'docs/Cloudflare/00-overview.md' });
const runtime = article('runtime', 'Workers 运行时', '/docs/Cloudflare/workers-runtime/');
const rate = article('rate', 'Rate Limiting API', '/docs/Cloudflare/rate/', { params: { linkTitle: '速率限制' } });
const queues = article('queues', 'Queues', '/docs/Cloudflare/queues/');
const cron = article('cron', 'Cron Triggers', '/docs/Cloudflare/cron/');
const guide = article('guide', 'Durable Objects 指南', '/docs/Cloudflare/durable/');
const workflow = article('workflow', 'Workflows 指南', '/docs/Cloudflare/workflows/');
const hidden = article('hidden', 'Hidden', '/docs/Cloudflare/hidden/', { hidden: true });
const workers = section('workers', 'Workers 与开发工具', '/docs/Cloudflare/workers/', [runtime, rate, queues, cron, hidden]);
const durable = section('durable', 'Durable Objects', '/docs/Cloudflare/durable-section/', [guide]);
const workflows = section('workflows', 'Workflows', '/docs/Cloudflare/workflows-section/', [workflow]);
const cloudflare = section('cloudflare', 'Cloudflare', '/docs/Cloudflare/', [overview, workers, durable, workflows]);

test('a chapter with enough siblings links the section hub and nearby articles only', () => {
  const before = JSON.stringify(cloudflare);
  const footer = docsRelatedFooter([cloudflare], rate.page);
  assert.deepEqual(footer, {
    hubs: [
      { href: '/docs/', label: '文档' },
      { href: '/docs/Cloudflare/00-overview/', label: 'Cloudflare 文档导航' },
    ],
    related: [
      { href: '/docs/Cloudflare/workers-runtime/', label: 'Workers 运行时' },
      { href: '/docs/Cloudflare/queues/', label: 'Queues' },
      { href: '/docs/Cloudflare/cron/', label: 'Cron Triggers' },
    ],
  });
  assert.equal(JSON.stringify(cloudflare), before);
  assert.deepEqual(docsRelatedFooter([cloudflare], rate.page), footer);
});

test('fewer than three siblings fall back to the same top-level section', () => {
  const smallWorkers = section('workers', 'Workers 与开发工具', '/docs/Cloudflare/workers/', [runtime, rate]);
  const tree = section('cloudflare', 'Cloudflare', '/docs/Cloudflare/', [overview, smallWorkers, durable, workflows]);
  const footer = docsRelatedFooter([tree], rate.page);
  assert.deepEqual(footer.related.map((item) => item.label), ['Workers 运行时', 'Durable Objects 指南', 'Workflows 指南']);
  assert.equal(footer.related.some((item) => item.href === rate.page.url || item.label === '文档导航'), false);
});

test('nearby siblings stay inside a window of five and keep tree order', () => {
  const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
  const articles = ids.map((id) => article(id, `Article ${id}`, `/docs/Group/${id}/`));
  const group = section('group', 'Group', '/docs/Group/', articles);
  const footer = docsRelatedFooter([group], articles[3].page);
  assert.deepEqual(footer.related.map((item) => item.href), ['/docs/Group/b/', '/docs/Group/c/', '/docs/Group/e/', '/docs/Group/f/', '/docs/Group/g/']);
  assert.equal(footer.hubs.length, 1);
});

test('the nearest overview is the section hub, including when the current page is that overview', () => {
  const mingOverview = article('ming-overview', 'Overview', '/docs/历史/明朝/00-overview/', { source: 'docs/历史/明朝/00-overview.md' });
  const zhu = article('zhu', '朱元璋', '/docs/历史/明朝/zhu/');
  const ancientOverview = article('ancient-overview', '概览', '/docs/历史/古代/00-overview/');
  const qing = article('qing', '清朝', '/docs/历史/古代/qing/');
  const tang = article('tang', '唐朝', '/docs/历史/古代/tang/');
  const song = article('song', '宋朝', '/docs/历史/古代/song/');
  const ming = section('ming', '明朝', '/docs/历史/ming/', [mingOverview, zhu]);
  const ancient = section('ancient', '中国古代史', '/docs/历史/ancient/', [ancientOverview, qing, tang, song, ming]);
  const history = section('history', '历史', '/docs/历史/', [ancient]);
  const articleFooter = docsRelatedFooter([history], zhu.page);
  assert.deepEqual(articleFooter.hubs, [
    { href: '/docs/', label: '文档' },
    { href: '/docs/历史/明朝/00-overview/', label: '明朝 Overview' },
  ]);
  assert.deepEqual(articleFooter.related.map((item) => item.label), ['清朝', '唐朝', '宋朝']);
  const overviewFooter = docsRelatedFooter([history], mingOverview.page);
  assert.deepEqual(overviewFooter.hubs, [
    { href: '/docs/', label: '文档' },
    { href: '/docs/历史/古代/00-overview/', label: '中国古代史 概览' },
  ]);
  assert.equal(overviewFooter.related.some((item) => item.href === mingOverview.page.url), false);
});

test('posts, docs sections and pages outside the tree do not invent sibling links', () => {
  assert.equal(docsRelatedFooter([cloudflare], page({ type: 'posts', id: 'post', title: '随笔' })), undefined);
  assert.equal(docsRelatedFooter([cloudflare], cloudflare.page), undefined);
  assert.deepEqual(docsRelatedFooter([cloudflare], page({ id: 'missing', url: '/docs/missing/' })), {
    hubs: [{ href: '/docs/', label: '文档' }],
    related: [],
  });
});

test('the docs footer is page content, while the sidebar still receives only the active branch', () => {
  const layout = readFileSync(new URL('../src/layouts/BookLayout.astro', import.meta.url), 'utf8');
  assert.match(layout, /docsRelatedFooter\(navigation, page\)/);
  assert.match(layout, /<Fragment slot="footer">/);
  assert.match(layout, /<DocsRelatedNav/);
  assert.match(layout, /<PageNavigation previous=\{previous\} next=\{next\}/);
  assert.match(layout, /navigation=\{toNavigation\(scopeNavigationForPage\(navigation, page\)\)\}/);
  assert.doesNotMatch(layout, /docsRelatedFooter\(scopeNavigationForPage/);
  assert.match(layout, /const title = pageNumber > 1 \? `\$\{pageTitle\} · 第 \$\{pageNumber\} 页` : pageTitle;/);
  const nav = readFileSync(new URL('../src/components/book/DocsRelatedNav.astro', import.meta.url), 'utf8');
  assert.match(nav, /data-docs-related/);
  assert.doesNotMatch(nav, /<aside/);
});
