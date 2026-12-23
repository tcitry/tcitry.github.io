import test from 'node:test';
import assert from 'node:assert/strict';
import {timelineDaySummary} from '../src/lib/timeline-agenda.mjs';

const title = '2026-01-01';
const summary = (html, overrides) => timelineDaySummary({title, html}, overrides);
const raw = (href) => `<p><a href="${href}">${href}</a></p>`;

test('date summaries prefer the edited topic and leave pinned headings alone', () => {
  const html = '<p>原文</p>';
  assert.equal(summary(html, {[title]: ' 新主题 '}), '新主题');
  assert.equal(summary(html, {[title]: '  '}), '原文');
  assert.equal(timelineDaySummary({title: 'Top 2026', html}), '');
});

test('TOC uses the first subject, skipping source markers, account names and related reading', () => {
  assert.equal(summary('<h3>📝 Published on site</h3><p><a href="/post/">文章标题：很长很长的副标题</a></p><h3>关联阅读</h3><ul><li>其他文章</li></ul>'), '文章标题');
  assert.equal(summary('<h3>❤️ Liked on X</h3>' + raw('https://x.com/name/status/12') + '<p>@name（昵称）：小游戏设计</p>'), '小游戏设计');
  assert.equal(summary('<p>⭐ Starred Github Repo</p>' + raw('https://github.com/owner/project')), 'project');
  assert.equal(summary('<blockquote>修订说明</blockquote><p>12:00</p>' + raw('https://www.site.test/path')), 'site.test');
  assert.equal(summary('<pre>unrelated</pre><img src="/pic.png">'), '图片');
});

test('ten visible characters include the ellipsis and never split an emoji', () => {
  assert.equal(summary('<p>一二三四五六七八九十</p>'), '一二三四五六七八九十');
  assert.equal(summary('', {[title]: '一二三四五六七八👩‍💻十多'}), '一二三四五六七八👩‍💻…');
});
