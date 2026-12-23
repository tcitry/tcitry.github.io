import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {build} from 'esbuild';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {parseFragment} from 'parse5';
import {buildTimelineAgenda, timelineDaySummary} from '../src/lib/timeline-agenda.mjs';

async function loadComponent(relativePath) {
  const result = await build({
    entryPoints: [new URL(relativePath, import.meta.url).pathname],
    bundle: true, platform: 'node', format: 'esm', write: false, jsx: 'automatic',
    loader: {'.css': 'empty', '.module.css': 'empty'},
    plugins: [{name: 'external-packages', setup(plugin) {
      plugin.onResolve({filter: /^[^./]/}, ({path}) => ({path: import.meta.resolve(path), external: true}));
    }}],
  });
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`);
}

function descendants(node) {
  return [node, ...(node.childNodes || []).flatMap(descendants)];
}

function textContent(node) {
  if (['script', 'style', 'template'].includes(node.tagName)) return '';
  return node.nodeName === '#text' ? node.value : (node.childNodes || []).map(textContent).join('');
}

test('timeline agenda uses the latest dated entry and stays read-only data', () => {
  const agenda = buildTimelineAgenda([
    {id: 'old', label: '2024-01-02', html: '<p>⭐ Starred Github Repo</p><p><a href="https://github.com/example/project">example/project</a></p>'},
    {id: 'day', label: '2026-09-08', html: '<p>📝 Published on site</p><p><a href="https://yindongliang.com/docs/agents/testing/">Agent 测试</a></p>'},
    {id: 'plain', label: '随记', html: '<p>没有日期</p>'},
  ]);
  assert.equal(agenda.events.length, 2);
  assert.deepEqual(agenda.focus, {year: 2026, month: 9, day: 8});
  assert.equal(agenda.events[1].id, 'day');
  assert.equal(agenda.events[1].title, 'Agent 测试');
  assert.equal(agenda.events[1].kind, 'publish');
  assert.equal(agenda.events[0].kind, 'star');
  assert.equal(agenda.events[0].title, 'example/p…');
  assert.equal(agenda.events[0].detail, 'example/project');
  assert.equal(agenda.events.some((event) => event.id === 'plain'), false);
  const source = readFileSync(new URL('../src/components/book/TimelineAgenda.tsx', import.meta.url), 'utf8');
  assert.match(source, /isReadOnly: true/);
  assert.match(source, /view: 'month'/);
  assert.match(source, /today\('Asia\/Shanghai'\)/);
  assert.match(source, /goToToday=\{goToToday\}/);
  assert.match(source, /date\.add\(\{months: direction\}\)/);
  assert.match(source, /parseDate\(requestedDate\)/);
  assert.match(source, /destination\.origin !== window\.location\.origin/);
  assert.match(source, /searchParams\.set\(timelineDateParam, date\.toString\(\)\)/);
  assert.doesNotMatch(source, /ViewSelector|TimeGrid|WeekHeader|onEventMove|onEventResize|onEventCreate/);
  assert.match(source, /<Agenda\.NavButton slot="previous" \/>\s*<Agenda\.TodayButton>今天<\/Agenda\.TodayButton>\s*<Agenda\.NavButton slot="next" \/>/);
  assert.match(source, /scrollIntoView/);
  assert.match(source, /data-book-island/);
});

test('calendar and TOC share one daily topic while previews retain multiple entries', () => {
  const items = [
    {id: 'star-url', label: '2026-11-29', html: '<h3>⭐ Starred Github Repo</h3><p><a href="https://github.com/anomalyco/rune">https://github.com/anomalyco/rune</a></p><p>Rune 是纯 Rust 写的原生 UI 框架。</p>'},
    {id: 'like', label: '2026-11-30', html: '<h3>❤️ Liked on X</h3><p><a href="https://x.com/KinGao476942/status/1">https://x.com/KinGao476942/status/1</a></p><p>@KinGao476942（Kin）：推荐 Addy Osmani 的长文</p><h3>⭐ Starred Github Repo</h3><p><a href="https://github.com/anomalyco/rune">https://github.com/anomalyco/rune</a></p>'},
    {id: 'links', label: '2026-11-23', html: '<p><a href="https://detail.design/">https://detail.design/</a></p><p>Detail 收集让产品显得经过推敲的那些小决策。</p>'},
    {id: 'publish-related', label: '2026-12-01', html: '<h3>📝 Published on site</h3><p><a href="https://yindongliang.com/docs/Linux/DevOps/november-2026-security-roundup/">2026 年 11 月安全事件汇总</a></p><p>按来源整理公开安全说明。</p><p>关联阅读</p><ul><li><a href="https://example.com/related">相关文章</a></li></ul>'},
  ];
  const summaries = {'2026-11-30': '如何核验AI输出', '2026-12-01': '11月安全事件'};
  const {events} = buildTimelineAgenda(items, summaries);
  for (const {id, label, html} of items) {
    const event = events.find((event) => event.id === id);
    assert.equal(event.title, timelineDaySummary({title: label, html}, summaries));
  }
  const [links, star, like, published] = events;
  assert.equal(star.title, 'rune');
  assert.match(star.detail, /纯 Rust/);
  assert.equal(like.title, '如何核验AI输出');
  assert.match(like.detail, /@KinGao476942：推荐 Addy Osmani 的长文\nanomalyco\/rune/);
  assert.match(links.detail, /detail\.design.*Detail 收集/);
  assert.equal(published.title, '11月安全事件');
  assert.match(published.detail, /2026 年 11 月安全事件汇总.*公开安全说明/);
  assert.doesNotMatch(published.detail, /相关文章|链接收录|站点发布/);
});

test('X posts without a colon keep the author in the preview and the subject in the cell', () => {
  const html = '<h3>❤️ Liked on X</h3><p><a href="https://x.com/name/status/12">https://x.com/name/status/12</a></p><p>@name（昵称）分享了游戏设计</p>';
  const {events: [event]} = buildTimelineAgenda([{id: 'post', label: '2026-12-22', html}]);
  assert.equal(event.title, '分享了游戏设计');
  assert.equal(event.detail, '@name：分享了游戏设计');
});

test('hero agenda controls opt out of the book button baseline and keep a framed month grid', () => {
  const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
  const controls = read('../src/styles/heroui-controls.css');
  const agenda = read('../src/components/book/timeline-agenda.css');
  const layout = read('../src/layouts/BookLayout.astro');
  const explorer = read('../src/components/book/DocsExplorer.tsx');
  assert.match(controls, /@layer base/);
  assert.match(controls, /\[data-book-island\][\s\S]*appearance:\s*none/);
  assert.match(controls, /border-width:\s*0/);
  assert.doesNotMatch(controls, /!important/);
  assert.match(layout, /heroui-controls\.css/);
  assert.match(agenda, /border:\s*1px solid var\(--border\)/);
  assert.match(agenda, /border-radius:\s*var\(--radius-2xl\)/);
  assert.match(agenda, /min-width:\s*0/);
  assert.match(explorer, /data-book-island/);
  assert.match(read('../src/components/book/DocsKpis.tsx'), /data-book-island/);
});

test('timeline page keeps the page title as its only h1', async () => {
  const [{default: TimelineAgenda}, timelineViewModule] = await Promise.all([
    loadComponent('../src/components/book/TimelineAgenda.tsx'),
    loadComponent('../src/components/book/TimelineView.tsx'),
  ]);
  const {TimelineHeader, default: TimelineView} = timelineViewModule;
  const items = [
    {id: 'day', label: '2026-09-08', html: '<p>📝 Published on site</p><p><a href="https://yindongliang.com/docs/agents/testing/">Agent 测试</a></p>'},
  ];
  const years = [
    {value: '/timeline/2026/', label: '2026'},
    {value: '/timeline/2025/', label: '2025'},
  ];
  const agenda = buildTimelineAgenda(items);
  const html = `${renderToStaticMarkup(createElement(TimelineHeader, {years, selected: years[0].value}))}${renderToStaticMarkup(createElement(TimelineAgenda, {events: agenda.events, focus: agenda.focus, years, currentYear: 2026}))}${renderToStaticMarkup(createElement(TimelineView, {items, year: '2026'}))}`;
  const nodes = descendants(parseFragment(html));
  const headings = nodes.filter((node) => node.tagName === 'h1');
  assert.equal(headings.length, 1, 'Expected a single H1: /timeline/');
  assert.equal(textContent(headings[0]).replace(/\s+/g, ' ').trim(), 'Timeline');
  const pageSource = readFileSync(new URL('../src/components/book/Timeline.astro', import.meta.url), 'utf8');
  assert.match(pageSource, /<TimelineHeader\b[\s\S]*?\{agenda\.focus && <TimelineAgenda[\s\S]*?<TimelineView items=/);
  assert.match(pageSource, /years=\{years\} currentYear=\{selectedYear\}/);
  const yearSelector = nodes.find((node) => (node.attrs || []).some((attr) => attr.name === 'data-timeline-year-select'));
  assert.equal(yearSelector?.tagName, 'select');
  assert.deepEqual(descendants(yearSelector).filter((node) => node.tagName === 'option').map((node) => (node.attrs || []).find((attr) => attr.name === 'value')?.value), years.map((item) => item.value));
  const agendaRoot = nodes.find((node) => (node.attrs || []).some((attr) => attr.name === 'data-timeline-agenda'));
  assert.ok((agendaRoot.attrs || []).some((attr) => attr.name === 'data-agenda-date' && attr.value === '2026-09-08'));
  const collection = nodes.find((node) => (node.attrs || []).some((attr) => attr.name === 'data-content-collection' && attr.value === 'timeline'));
  assert.ok(nodes.indexOf(headings[0]) < nodes.indexOf(agendaRoot), 'The Timeline title precedes Agenda');
  assert.ok(nodes.indexOf(yearSelector) < nodes.indexOf(agendaRoot), 'The year selector precedes Agenda');
  assert.ok(nodes.indexOf(agendaRoot) < nodes.indexOf(collection), 'The records follow Agenda');
  const month = nodes.find((node) => (node.attrs || []).some((attr) => attr.name === 'data-slot' && attr.value === 'agenda-heading'));
  assert.equal(month?.tagName, 'h2');
  assert.equal(textContent(month).replace(/\s+/g, ' ').trim(), '2026年9月');
  assert.ok((month.attrs || []).some((attr) => attr.name === 'class' && attr.value.split(/\s+/).includes('agenda__heading')));
  assert.match(html, /data-timeline-agenda/);
  assert.match(html, /data-view="month"/);
  const navigation = nodes.find((node) => (node.attrs || []).some((attr) => attr.name === 'data-slot' && attr.value === 'agenda-navigation'));
  const controls = descendants(navigation).filter((node) => node.tagName === 'button');
  assert.deepEqual(controls.map((node) => textContent(node).replace(/\s+/g, ' ').trim()), ['', '今天', '']);
  const today = controls[1];
  const todayClass = (today.attrs || []).find((attr) => attr.name === 'class')?.value.split(/\s+/) ?? [];
  assert.ok(todayClass.includes('agenda__today-button'));
  assert.ok(todayClass.includes('button--outline'));
  assert.ok(todayClass.includes('button--sm'));
  assert.equal(nodes.filter((node) => node.tagName === 'button' && textContent(node).includes('Today')).length, 0);
});
