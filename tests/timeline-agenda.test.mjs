import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {buildTimelineAgenda} from '../src/lib/timeline-agenda.mjs';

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
  assert.match(source, /<h2 className=\{agenda\.slots\.heading\(\)\} data-slot="agenda-heading">/);
  assert.doesNotMatch(source, /Agenda\.Heading|<h1/);
});
