import test from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import Cloud from '@gravity-ui/icons/Cloud';
import Code from '@gravity-ui/icons/Code';
import CodePullRequest from '@gravity-ui/icons/CodePullRequest';
import Cpu from '@gravity-ui/icons/Cpu';
import FileText from '@gravity-ui/icons/FileText';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';

async function load(path) {
  const result = await build({
    entryPoints: [new URL(path, import.meta.url).pathname],
    bundle: true, platform: 'node', format: 'esm', write: false, jsx: 'automatic',
    loader: {'.css': 'empty', '.module.css': 'empty'},
    plugins: [{name: 'external-packages', setup(plugin) {
      plugin.onResolve({filter: /^[^./]/}, ({path: specifier}) => ({path: import.meta.resolve(specifier), external: true}));
    }}],
  });
  return import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].text).toString('base64'));
}

const [{default: DocsKpis}, {default: DocsRecent}] = await Promise.all([
  load('../src/components/book/DocsKpis.tsx'),
  load('../src/components/book/DocsRecent.tsx'),
]);

const kpis = renderToStaticMarkup(createElement(DocsKpis, {docCount: 13, wordCount: 24000, sectionCount: 7, newThisMonth: 2, previousMonth: 1, recent30: 3, previous30: 1}));
const declining = renderToStaticMarkup(createElement(DocsKpis, {docCount: 13, wordCount: 24000, sectionCount: 7, newThisMonth: 1, previousMonth: 8, recent30: 2, previous30: 9}));
const recent = renderToStaticMarkup(createElement(DocsRecent, {items: [
  {href: '/docs/AI/agents/', title: 'Agent 运行时', date: '2026-12-01', section: 'AI', words: 495, minutes: 2},
  {href: '/docs/%22Linux%22/shell/', title: '<img alt="x">', date: '2026-10-15', section: 'Linux'},
]}));
const iconMapping = renderToStaticMarkup(createElement(DocsRecent, {items: [
  {href: '/docs/AI/', title: 'AI', date: '', section: 'AI'},
  {href: '/docs/Frontend/', title: 'Frontend', date: '', section: 'Frontend'},
  {href: '/docs/Git/', title: 'Git', date: '', section: 'Git'},
  {href: '/docs/Cloudflare/', title: 'Cloudflare', date: '', section: 'Cloudflare'},
  {href: '/docs/Unknown/', title: 'Unknown', date: '', section: 'Unknown'},
  {href: '/docs/constructor/', title: 'constructor', date: '', section: 'constructor'},
  {href: '/docs/toString/', title: 'toString', date: '', section: 'toString'},
]}));
const empty = renderToStaticMarkup(createElement(DocsRecent, {items: []}));

test('the docs KPI group keeps the landing phrases', () => {
  assert.match(kpis, /data-docs-kpis/);
  assert.match(kpis, /aria-label="共 13 篇文档，2.4 万字，7 个专题，近 30 天 3 篇"/);
  assert.match(kpis, /data-docs-kpi="docs"/);
  assert.match(kpis, /data-docs-kpi="words"/);
  assert.match(kpis, /data-docs-kpi="topics"/);
  assert.match(kpis, /data-docs-kpi="recent"/);
  assert.match(kpis, />文档</);
  assert.match(kpis, />本月新发 2</);
  assert.match(kpis, />字数</);
  assert.match(kpis, />约 1 小时</);
  assert.match(kpis, />专题</);
  assert.doesNotMatch(kpis, />共 13 篇文档</);
  assert.doesNotMatch(kpis, />7 个专题</);
  assert.match(kpis, />近 30 天</);
  assert.match(kpis, />新发表</);
  assert.match(kpis, /trend-chip__value[^>]*>1</);
  assert.match(kpis, /trend-chip__suffix[^>]*>较上月</);
  assert.match(kpis, /trend-chip__value[^>]*>2</);
  assert.match(kpis, /trend-chip__suffix[^>]*>较前 30 天</);
  assert.doesNotMatch(kpis, /\+1 较上月|\+2 较前 30 天/);
  assert.match(declining, /data-trend="down"/);
  assert.match(declining, /trend-chip__value[^>]*>7</);
  assert.doesNotMatch(declining, />-7 较上月|-7 较前 30 天|↓ -7/);
});

test('recent docs render as a timeline of working links', () => {
  assert.match(recent, /data-docs-recent/);
  assert.match(recent, /aria-label="最近更新"/);
  assert.match(recent, /data-slot="timeline"/);
  assert.match(recent, /href="\/docs\/AI\/agents\/"/);
  assert.match(recent, />Agent 运行时</);
  assert.match(recent, /dateTime="2026-12-01"/);
  assert.match(recent, /timeline--sm/);
  assert.match(recent, /timeline--compact/);
  assert.match(recent, /timeline__item--align-center/);
  assert.match(recent, /timeline__content flex flex-row flex-wrap items-center gap-1/);
  assert.match(recent, /max-w-full text-xs leading-tight whitespace-normal/);
  assert.match(recent, /no-underline hover:underline decoration-muted\/50 decoration-1 underline-offset-4/);
  assert.match(recent, /leading-tight/);
  assert.match(recent, /leading-snug/);
  assert.doesNotMatch(recent, /mt-1|leading-5/);
  assert.match(recent, /data-book-island/);
  assert.match(recent, /chip--sm/);
  assert.match(recent, /chip--soft/);
  assert.match(recent, /data-docs-pill/);
  assert.match(recent, /data-docs-words/);
  assert.match(recent, /495 字 · 2 分钟/);
  assert.doesNotMatch(recent, /docs-index__recent/);
  assert.match(recent, />Linux</);
  assert.match(recent, /&lt;img alt=&quot;x&quot;&gt;/);
  assert.doesNotMatch(recent, /<img alt="x">/);
  assert.match(empty, /暂无已发布文档/);
  assert.doesNotMatch(empty, /data-docs-recent/);
});

test('recent docs use section icons with a generic fallback', () => {
  const icons = Array.from(iconMapping.matchAll(/<svg\b[^>]*>[\s\S]*?<\/svg>/g), ([svg]) => svg);
  const expected = [Cpu, Code, CodePullRequest, Cloud, FileText, FileText, FileText].map((Icon) => renderToStaticMarkup(createElement(Icon)));
  assert.equal(new Set(icons.slice(0, 4)).size, 4);
  assert.deepEqual(icons, expected);
});
