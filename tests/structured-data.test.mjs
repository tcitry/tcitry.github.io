import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { breadcrumbList, structuredDataFor } from '../src/lib/structured-data.mjs';

const page = (overrides = {}) => ({
  url: '/posts/example/', title: '示例文章', description: '摘要', summary: '', html: '<p>正文</p>',
  kind: 'page', section: 'posts', type: 'posts', date: '2026-01-02', lastmod: '2026-02-03',
  ...overrides,
});
const pages = [
  page({ url: '/docs/', title: '文档', kind: 'section', type: 'docs', section: 'docs' }),
  page({ url: '/docs/Apple/', title: 'Apple', kind: 'section', type: 'docs', section: 'docs' }),
  page({ url: '/docs/Apple/SwiftUI/', title: 'SwiftUI', kind: 'section', type: 'docs', section: 'docs' }),
  page({ url: '/docs/App/', title: 'App', kind: 'section', type: 'docs', section: 'docs' }),
];

test('the homepage emits WebSite JSON-LD without a search target or FAQ', () => {
  const data = structuredDataFor(page({ url: '/', title: "LYon's Blog", kind: 'home', type: '', section: '' }), {
    description: '尹东亮的博客', canonical: 'https://yindongliang.com/',
  });
  assert.equal(data['@context'], 'https://schema.org');
  assert.equal(data['@graph'].length, 1);
  assert.equal(data['@graph'][0]['@type'], 'WebSite');
  assert.equal(data['@graph'][0].url, 'https://yindongliang.com/');
  assert.equal(data['@graph'][0].potentialAction, undefined);
  assert.equal(JSON.stringify(data).includes('SearchAction'), false);
  assert.equal(JSON.stringify(data).includes('FAQPage'), false);
});

test('docs pages use TechArticle and a path-segment breadcrumb', () => {
  const doc = page({
    url: '/docs/Apple/SwiftUI/View/rounded-rectangle/',
    title: 'RoundedRectangle', type: 'docs', section: 'docs',
  });
  const data = structuredDataFor(doc, {
    description: '圆角矩形的用法。', canonical: 'https://yindongliang.com/docs/Apple/SwiftUI/View/rounded-rectangle/',
    pages, image: 'https://yindongliang.com/cover.jpg',
  });
  const types = data['@graph'].map((node) => node['@type']);
  assert.deepEqual(types, ['TechArticle', 'BreadcrumbList']);
  const article = data['@graph'][0];
  assert.equal(article.headline, 'RoundedRectangle');
  assert.equal(article.datePublished, '2026-01-02');
  assert.equal(article.image, 'https://yindongliang.com/cover.jpg');
  const names = data['@graph'][1].itemListElement.map((item) => item.name);
  assert.deepEqual(names, ['首页', '文档', 'Apple', 'SwiftUI', 'View', 'RoundedRectangle']);
  assert.equal(names.includes('App'), false);
});

test('posts keep BlogPosting and do not invent FAQ schema', () => {
  const data = structuredDataFor(page(), {
    description: '摘要', canonical: 'https://yindongliang.com/posts/example/', pages,
  });
  assert.deepEqual(data['@graph'].map((node) => node['@type']), ['BlogPosting', 'BreadcrumbList']);
  const names = breadcrumbList(page(), pages).itemListElement.map((item) => item.name);
  assert.deepEqual(names, ['首页', '文章', '示例文章']);
  assert.equal(JSON.stringify(data).includes('FAQPage'), false);
});

test('missing pages and weekly articles do not gain a docs breadcrumb', () => {
  assert.equal(structuredDataFor(page(), { description: '摘要', notFound: true }), undefined);
  const weekly = structuredDataFor(page({ url: '/weekly/12/', type: 'weekly', section: 'weekly', title: '第 12 期' }), {
    description: '本周', canonical: 'https://yindongliang.com/weekly/12/',
  });
  assert.deepEqual(weekly['@graph'].map((node) => node['@type']), ['BlogPosting']);
});

test('the layout passes one JSON-LD graph and does not add FAQ schema', () => {
  const layout = readFileSync(new URL('../src/layouts/BookLayout.astro', import.meta.url), 'utf8');
  assert.match(layout, /structuredDataFor\(page/);
  assert.equal(layout.includes('FAQPage'), false);
  assert.equal(layout.includes('SearchAction'), false);
});
