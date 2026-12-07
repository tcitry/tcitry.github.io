import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { metaDescription, namedDescriptions } from '../src/lib/meta-description.mjs';

const page = (overrides = {}) => ({
  url: '/posts/example/', title: '示例', description: '', summary: '', html: '',
  kind: 'page', section: 'posts', type: 'posts', ...overrides,
});
const english = "LYon's Blog offers insights on algorithms, coding, technology, and personal reflections. Explore tutorials, resources, and more.";

test('auto descriptions skip a leading or trailing ByAI disclaimer and keep two sentences', () => {
  const useful = '这篇笔记说明如何为静态博客写 meta description。读者可以据此检查搜索结果摘要。';
  const later = '后文不该整段进入摘要。';
  const disclaimer = '<p>AI 参与说明：Codex 协助更新本文，正文内容保持原有表述。</p>';
  assert.equal(metaDescription(page({ html: `${disclaimer}<p>${useful}</p><p>${later}</p>` })), useful);
  assert.equal(metaDescription(page({ html: `<p>${useful}</p>${disclaimer}` })), useful);
  assert.equal(metaDescription(page({
    html: `<blockquote class="book-hint"><p>AI 参与说明（Agent：Codex）：本文由 Codex 协助梳理。</p><p>本次模型未取得运行记录，请读者自行甄别。</p></blockquote><p>${useful}</p>`,
  })), useful);
});

test('a conclusion section is preferred to the opening background', () => {
  const html = '<p>开头先交代很长的背景，读者要看到的不是这段过程说明。</p><h2>结论</h2><p>最后读者能判断该选哪一种方案。迁移时要保留原来的链接。</p>';
  assert.equal(metaDescription(page({ html })), '最后读者能判断该选哪一种方案。迁移时要保留原来的链接。');
});

test('an authored description wins unless it is itself a disclaimer', () => {
  assert.equal(metaDescription(page({ description: '手写的读者摘要。', html: '<p>正文里更长的一段话不该覆盖作者写好的摘要。</p>' })), '手写的读者摘要。');
  const html = '<p>正文给出可以核对的结论，读者能据此判断这篇笔记解决什么问题。</p>';
  assert.equal(metaDescription(page({ description: 'AI 参与说明：这段不能当摘要。', html })), '正文给出可以核对的结论，读者能据此判断这篇笔记解决什么问题。');
});

test('captions are skipped in legacy weekly descriptions, summaries and body HTML', () => {
  const caption = '图为 GitHub 吉祥物 Octocat，也叫章鱼猫。';
  const lead = '本期记录静态博客新增周刊的过程，并分享用于编排每周笔记的工具。';
  const html = `<figure><img src="cover.jpg"><figcaption>吉祥物照片</figcaption></figure><p>配图：${caption}</p><p>${lead}</p>`;
  assert.equal(metaDescription(page({ type: 'weekly', description: caption, summary: caption, html })), lead);
  assert.equal(metaDescription(page({ type: 'weekly', description: caption, summary: caption })), '算法、编程、技术笔记与个人记录。');
  assert.equal(metaDescription(page({ type: 'weekly', description: lead, html })), lead);
});

test('major tag pages get distinct descriptions about their topic', () => {
  const titles = ['Swift', 'AI', '源码分析'];
  const descriptions = titles.map(title => metaDescription(page({ title, kind: 'term', section: 'tags' })));
  assert.equal(new Set(descriptions).size, titles.length);
  assert.match(descriptions[0], /Swift/);
  assert.match(descriptions[1], /AI Agent/);
  assert.match(descriptions[2], /开源项目/);
});

test('special pages and section hubs do not use the generic English blurb', () => {
  for (const [url, description] of Object.entries(namedDescriptions)) {
    const described = metaDescription(page({
      url, description: '', summary: english, html: '',
      kind: url === '/' ? 'home' : 'section',
      section: url.startsWith('/docs') ? 'docs' : '',
      type: url.split('/').filter(Boolean)[0] || '',
      title: 'Docs',
    }));
    assert.equal(described, description, url);
    assert.equal(described.includes('offers insights'), false);
  }
  assert.equal(metaDescription(page({
    url: '/docs/Linux/', title: 'Linux', kind: 'section', section: 'docs', type: 'docs', html: '',
  })), 'Linux专题：这一目录下的笔记与教程。');
});

test('the layout no longer falls back to the English blurb', () => {
  const layout = readFileSync(new URL('../src/layouts/BookLayout.astro', import.meta.url), 'utf8');
  assert.equal(layout.includes(english), false);
  assert.match(layout, /metaDescription\(page\)/);
  const home = readFileSync(new URL('../src/components/book/PageContent.astro', import.meta.url), 'utf8');
  assert.match(home, /© 2012–2026 YINDONGLIANG/);
  assert.equal(home.includes('2012 - 2025'), false);
});
