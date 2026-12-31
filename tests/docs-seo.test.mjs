import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { bookTitle, hasAuthoredHtml, headTitle } from '../src/components/book/helpers.ts';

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

test('non-docs pages and weekly sections keep their existing titles', () => {
  assert.equal(headTitle(page({ type: 'posts', title: '一篇随笔', source: 'posts/2026/note.md' })), '一篇随笔');
  assert.equal(headTitle(page({ type: 'about', title: 'About', source: 'about/_index.md', params: { linkTitle: '关于' } })), '关于');
  assert.equal(headTitle(page({ type: 'weekly', kind: 'page', title: '本周', source: 'weekly/2026/001.md' })), '001 本周');
  assert.equal(headTitle(page({ type: 'weekly', kind: 'section', title: 'Ignored', source: 'weekly/2026/_index.md' })), '2026');
  assert.equal(headTitle(page({ title: '', source: 'docs/SwiftUI/View/rounded.md' })), 'Rounded');
});

test('docs section roots use the front matter title and keep the sidebar short name', () => {
  const hub = page({
    kind: 'section',
    title: 'Frontend：浏览器界面、语言与工程实践',
    source: 'docs/Frontend/_index.md',
    params: { linkTitle: 'Frontend' },
  });
  assert.equal(headTitle(hub), 'Frontend：浏览器界面、语言与工程实践');
  assert.equal(bookTitle(hub), 'Frontend');
  const nested = page({
    kind: 'section',
    title: 'Agents：工具、权限与工作流',
    source: 'docs/AI/Agents/_index.md',
    params: { linkTitle: 'Agents' },
  });
  assert.equal(headTitle(nested), 'Agents：工具、权限与工作流');
  assert.equal(bookTitle(nested), 'Agents');
  assert.equal(headTitle(page({ kind: 'section', title: '  ', source: 'docs/Cloudflare/_index.md' })), 'Cloudflare');
  assert.equal(headTitle(page({ kind: 'section', title: '', source: 'docs/AI/_index.md' })), 'AI');
});

test('empty docs folder markup is not treated as authored overview prose', () => {
  assert.equal(hasAuthoredHtml(''), false);
  assert.equal(hasAuthoredHtml('   '), false);
  assert.equal(hasAuthoredHtml('<p></p>'), false);
  assert.equal(hasAuthoredHtml('<p> &nbsp; </p>'), false);
  assert.equal(hasAuthoredHtml('<p>这一节介绍目录里的文档。</p>'), true);
});

test('docs pages keep the article title order and the previous/next footer without the related block', () => {
  const layout = readFileSync(new URL('../src/layouts/BookLayout.astro', import.meta.url), 'utf8');
  const content = readFileSync(new URL('../src/components/book/PageContent.astro', import.meta.url), 'utf8');
  assert.match(layout, /<Fragment slot="footer">/);
  assert.match(layout, /<PageNavigation previous=\{previous\} next=\{next\}/);
  assert.match(layout, /const pageSuffix = pageNumber > 1 \? ` · 第 \$\{pageNumber\} 页` : '';/);
  assert.match(layout, /const title = pageTitle \+ pageSuffix;/);
  assert.match(layout, /const timelineIndexTitle = '时间线：发布、周刊与公开记录';/);
  assert.match(layout, /page\.url === '\/timeline\/'\s*\n\s*\? timelineIndexTitle/);
  assert.match(layout, /seo=\{\{ title: documentTitle, openGraphTitle,/);
  assert.match(layout, /const docsSection = page\.kind === 'section' && page\.type === 'docs'/);
  assert.match(layout, /openGraphTitle,/);
  assert.match(layout, /navigation=\{\[docsLink, \.\.\.toNavigation\(docsTreeForPage\(page\)\)\]\}/);
  assert.doesNotMatch(layout, /DocsRelatedNav|docsRelatedFooter|data-docs-related/);
  const menuAt = layout.indexOf('menu: [');
  const menu = layout.slice(menuAt, layout.indexOf('];', menuAt));
  assert.doesNotMatch(menu, /\/docs\//);
  assert.match(menu, /id: 'github'/);
  assert.match(layout, /const docsLink = \{ id: 'docs'/);
  assert.doesNotMatch(content, /data-docs-folder-index/);
  assert.match(content, /page\.section !== 'docs'/);
  assert.match(readFileSync(new URL('../src/components/book/helpers.ts', import.meta.url), 'utf8'), /hasAuthoredHtml\(page\.html\)/);
});
