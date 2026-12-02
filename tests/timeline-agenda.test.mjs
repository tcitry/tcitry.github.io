import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {build} from 'esbuild';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {parseFragment} from 'parse5';
import {buildTimelineAgenda} from '../src/lib/timeline-agenda.mjs';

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
  assert.equal(agenda.events.some((event) => event.id === 'plain'), false);
  const source = readFileSync(new URL('../src/components/book/TimelineAgenda.tsx', import.meta.url), 'utf8');
  assert.match(source, /isReadOnly: true/);
  assert.match(source, /defaultView: 'month'/);
  assert.doesNotMatch(source, /onEventMove|onEventResize|onEventCreate/);
  assert.match(source, /scrollIntoView/);
});

test('timeline page keeps the page title as its only h1', async () => {
  const [{default: TimelineAgenda}, {default: TimelineView}] = await Promise.all([
    loadComponent('../src/components/book/TimelineAgenda.tsx'),
    loadComponent('../src/components/book/TimelineView.tsx'),
  ]);
  const items = [
    {id: 'day', label: '2026-09-08', html: '<p>📝 Published on site</p><p><a href="https://yindongliang.com/docs/agents/testing/">Agent 测试</a></p>'},
  ];
  const agenda = buildTimelineAgenda(items);
  // Timeline.astro renders the agenda above TimelineView. verify:release counts every h1 in that HTML.
  const html = `${renderToStaticMarkup(createElement(TimelineAgenda, {events: agenda.events, focus: agenda.focus}))}${renderToStaticMarkup(createElement(TimelineView, {items}))}`;
  const nodes = descendants(parseFragment(html));
  const headings = nodes.filter((node) => node.tagName === 'h1');
  assert.equal(headings.length, 1, 'Expected a single H1: /timeline/');
  assert.equal(textContent(headings[0]).replace(/\s+/g, ' ').trim(), 'Timeline');
  const month = nodes.find((node) => (node.attrs || []).some((attr) => attr.name === 'data-slot' && attr.value === 'agenda-heading'));
  assert.equal(month?.tagName, 'h2');
  assert.equal(textContent(month).replace(/\s+/g, ' ').trim(), '2026年9月');
  assert.ok((month.attrs || []).some((attr) => attr.name === 'class' && attr.value.split(/\s+/).includes('agenda__heading')));
  assert.match(html, /data-timeline-agenda/);
});
