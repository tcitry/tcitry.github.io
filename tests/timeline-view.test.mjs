import test from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';

const result = await build({
  entryPoints: [new URL('../src/components/book/TimelineView.tsx', import.meta.url).pathname],
  bundle: true, platform: 'node', format: 'esm', write: false, jsx: 'automatic',
  loader: {'.css': 'empty', '.module.css': 'empty'},
  plugins: [{name: 'external-packages', setup(plugin) {
    plugin.onResolve({filter: /^[^./]/}, ({path}) => ({path: import.meta.resolve(path), external: true}));
  }}],
});
const {default: TimelineView} = await import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].text).toString('base64'));

const articles = [
  ['/posts/2026/contract-testing/', '契约测试'],
  ['https://yindongliang.com/docs/agents/testing/', 'Agent 测试'],
  ['https://yindongliang.com/posts/2026/weaving/', '知识编织'],
];
const articleList = `<ul>${articles.map(([href, label]) => `<li><a href="${href}">${label}</a></li>`).join('')}</ul>`;
const primary = 'https://yindongliang.com/docs/Cloudflare/AI-Agents/cloudflare-agents-sdk-guide/';
const dayList = `<ul>
  <li><a href="https://yindongliang.com/docs/Frontend/TanStack/tanstack-ai-vs-ai-sdk/">TanStack AI 1.0 与 AI SDK 7：机制、能力与工程选型</a> — 模型接入桥接与界面消息协议对照</li>
  <li><a href="https://yindongliang.com/docs/Cloudflare/workflows-api-and-recovery/">Workflows：实例、步骤、事件与恢复 API 实战</a> — 执行步骤持久化与重放的相邻能力</li>
</ul>`;
const html = renderToStaticMarkup(createElement(TimelineView, {items: [
  {id: 'x', label: '2026-09-08', html: '<p>🐦 Posted on X</p><p><a href="https://x.com/example/status/42">https://x.com/example/status/42</a></p>'},
  {id: 'publish', label: '2026-09-08', html: `<p>📝 Published on site</p>${articleList}<p>放在同一张知识网上。</p>`},
  {id: 'weekly', label: '2026-09-09', html: `<p>📰 Weekly published</p>${articleList}`},
  {id: 'star', label: '2026-09-08', html: '<p>⭐ Starred Github Repo</p><p><a href="https://github.com/example/project">https://github.com/example/project</a></p>'},
  {id: 'publish-day', label: '2026-10-24', html: `<p>📝 Published on site</p><p><a href="${primary}">${primary}</a></p><p>用工单 T-42 串起 Cloudflare Agents SDK。</p>${dayList}`},
  {id: 'publish-caption', label: '2026-10-25', html: `<p>📝 Published on site</p><p><a href="https://example.com/primary">https://example.com/primary</a></p><p>当天说明。</p><p>关联阅读</p><ul><li><a href="https://example.com/related">相关文章</a> — 补充</li></ul>`},
  {id: 'publish-solo', label: '2026-10-26', html: '<p>📝 Published on site</p><p><a href="https://example.com/only">https://example.com/only</a></p>'},
  {id: 'plain', label: '2026-10-27', html: '<p>关联阅读</p><ul><li><a href="https://example.com/plain">普通链接</a></li></ul>'},
  {id: 'like', label: '2026-10-28', html: '<h3><a class="anchor" href="#liked-on-x">#</a>❤️ Liked on X</h3><p><a href="https://x.com/example/status/99">https://x.com/example/status/99</a></p><p>我看到了 ❤️ Liked on X 字样。</p><p><code>❤️ Liked on X</code></p>'},
  {id: 'like-star', label: '2026-10-29', html: '<p>❤️ Liked on X</p><p><a href="https://x.com/example/status/100">https://x.com/example/status/100</a></p><h3>⭐ Starred Github Repo<a class="anchor" href="#starred">#</a></h3><p><a href="https://github.com/example/project">https://github.com/example/project</a></p>'},
]}));

function event(id) {
  const start = html.indexOf(`id="${id}"`);
  assert.ok(start >= 0, id);
  const end = html.indexOf(`id="`, start + 1);
  return html.slice(start, end === -1 ? undefined : end);
}

test('timeline hubs keep every related article link and X posts stay a single status', () => {
  const posted = event('x');
  assert.match(posted, /data-timeline-kind="x"/);
  assert.match(posted, /X 发布/);
  assert.match(posted, /1 个链接/);
  assert.doesNotMatch(posted, /篇发布|条关联|data-timeline-hub|data-timeline-related-caption/);
  assert.match(posted, /href="https:\/\/x\.com\/example\/status\/42"/);

  const published = event('publish');
  assert.match(published, /data-timeline-kind="publish"/);
  assert.match(published, /data-timeline-hub="true"/);
  assert.match(published, /站点发布/);
  assert.match(published, /2 条关联/);
  assert.doesNotMatch(published, /个链接|篇发布/);
  assert.match(published, /放在同一张知识网上/);
  const weekly = event('weekly');
  assert.match(weekly, /data-timeline-kind="weekly"/);
  assert.match(weekly, /data-timeline-hub="true"/);
  assert.match(weekly, /Weekly 发布/);
  assert.match(weekly, /2 条关联/);
  for (const hub of [published, weekly]) {
    for (const [href, label] of articles) {
      assert.match(hub, new RegExp(`href="${href.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`));
      assert.match(hub, new RegExp(label));
    }
  }
  const day = event('publish-day');
  assert.match(day, /data-timeline-hub="true"/);
  assert.match(day, /1 篇发布 · 2 条关联/);
  assert.doesNotMatch(day, /个链接|data-timeline-related-caption/);
  const primaryPattern = primary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  assert.match(day, new RegExp(`href="${primaryPattern}"`));
  assert.match(day, new RegExp(`>${primaryPattern}<`));
  assert.match(day, /TanStack AI 1\.0 与 AI SDK 7：机制、能力与工程选型/);
  assert.match(day, /Workflows：实例、步骤、事件与恢复 API 实战/);
  assert.match(day, /用工单 T-42 串起 Cloudflare Agents SDK。/);
  const caption = event('publish-caption');
  assert.match(caption, /1 篇发布 · 1 条关联/);
  assert.match(caption, /<p data-timeline-related-caption="">关联阅读<\/p>/);
  assert.match(caption, /href="https:\/\/example\.com\/related"/);
  assert.equal(caption.match(/data-timeline-related-caption/g)?.length, 1);
  const solo = event('publish-solo');
  assert.match(solo, /1 篇发布/);
  assert.doesNotMatch(solo, /个链接|条关联|data-timeline-related-caption/);
  const plain = event('plain');
  assert.match(plain, /1 个链接/);
  assert.doesNotMatch(plain, /data-timeline-hub|data-timeline-related-caption|篇发布|条关联/);
  assert.match(plain, /关联阅读/);
  const starred = event('star');
  assert.match(starred, /data-timeline-kind="star"/);
  assert.match(starred, /GitHub Star/);
  assert.match(starred, /1 个链接/);
  assert.doesNotMatch(starred, /data-timeline-hub/);
  assert.doesNotMatch(html, /chat-source|data-slot="disclosure"|data-timeline-related=/);
  assert.equal(html.match(/<svg\b/g)?.length, 10);
});

test('liked days use the Heart icon and every official marker is an entry title', () => {
  const liked = event('like');
  assert.match(liked, /data-timeline-kind="like"/);
  assert.match(liked, /X 点赞/);
  assert.match(liked, /1 个链接/);
  assert.doesNotMatch(liked, /X 发布|链接收录|data-timeline-hub|data-timeline-related-caption/);
  assert.match(liked, /M1\.633 2\.796/);
  assert.match(liked, /<h3 data-timeline-entry-title=""><a class="anchor" href="#liked-on-x">#<\/a>❤️ Liked on X<\/h3>/);
  assert.equal(liked.match(/data-timeline-entry-title/g)?.length, 1);
  assert.match(liked, /<p>我看到了 ❤️ Liked on X 字样。<\/p>/);
  assert.match(liked, /<p><code>❤️ Liked on X<\/code><\/p>/);

  const mixed = event('like-star');
  assert.match(mixed, /data-timeline-kind="star"/);
  assert.match(mixed, /GitHub Star/);
  assert.match(mixed, /m9\.194 5/);
  assert.doesNotMatch(mixed, /M1\.633 2\.796|X 点赞|data-timeline-hub/);
  assert.match(mixed, /<p data-timeline-entry-title="">❤️ Liked on X<\/p>/);
  assert.match(mixed, /<h3 data-timeline-entry-title="">⭐ Starred Github Repo<a class="anchor" href="#starred">#<\/a><\/h3>/);
  assert.equal(mixed.match(/data-timeline-entry-title/g)?.length, 2);

  const posted = event('x');
  assert.match(posted, /data-timeline-kind="x"/);
  assert.match(posted, /X 发布/);
  assert.match(posted, /M13\.5 8a5\.5/);
  assert.doesNotMatch(posted, /X 点赞|M1\.633 2\.796/);
  assert.match(posted, /<p data-timeline-entry-title="">🐦 Posted on X<\/p>/);

  const caption = event('publish-caption');
  assert.match(caption, /<p data-timeline-entry-title="">📝 Published on site<\/p>/);
  assert.match(caption, /<p data-timeline-related-caption="">关联阅读<\/p>/);
  assert.equal(caption.match(/data-timeline-entry-title/g)?.length, 1);
  assert.equal(caption.match(/data-timeline-related-caption/g)?.length, 1);
  assert.doesNotMatch(caption, /data-timeline-entry-title=""[^>]*data-timeline-related-caption|data-timeline-related-caption=""[^>]*data-timeline-entry-title/);

  assert.doesNotMatch(event('plain'), /data-timeline-entry-title/);
  for (const id of ['publish', 'weekly', 'star', 'publish-day', 'publish-solo']) {
    assert.match(event(id), /data-timeline-entry-title/, id);
  }
});
