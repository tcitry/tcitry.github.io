import test from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';

const result = await build({
  entryPoints: [new URL('../src/components/book/timeline-presentation.ts', import.meta.url).pathname],
  bundle: true, platform: 'node', format: 'esm', write: false,
});
const {getTimelinePresentation, hubLinkLabel, markHubRelatedCaption, markTimelineEntryTitles} = await import(
  'data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].text).toString('base64')
);
const present = (html, label = '2026-09-08') => getTimelinePresentation({html, label});
const link = (url, label = url) => `<a href="${url}">${label}</a>`;
const repository = 'https://github.com/example/project';
const star = '<p>⭐ Starred Github Repo</p>';

test('pinned groups keep their priority and count links without inventing a weekday', () => {
  assert.deepEqual(present(star + `<p>${link(repository)}</p>`, 'Top 2026'), {
    kind: 'pinned', label: '置顶', linkCount: 1,
  });
  assert.equal(present('<p>置顶建议</p>', 'Top choices').kind, 'note');
});

test('an exact X post marker and a status link stay a simple post', () => {
  const marker = '<p>🐦 Posted on X</p>';
  const status = 'https://x.com/example/status/1234567890123456789';
  assert.deepEqual(present(`${marker}<p>${link(status)}</p>`), {
    kind: 'x', label: 'X 发布', linkCount: 1, weekday: '星期二',
  });
  assert.equal(present(`<blockquote>整理说明</blockquote>${marker}<p>\n${link(`${status}?s=20`)}\n</p>`).kind, 'x');
  assert.equal(present(`${marker}<p>${link('https://www.x.com/i/web/status/42')}</p>`).kind, 'x');
  assert.equal(present(`${marker}<p>${link('https://x.com/example/status/42/photo/1')}</p>`).kind, 'x');
  const listed = present(`${marker}<ul><li>${link(status)}</li><li>${link('https://example.com/extra')}</li></ul>`);
  assert.equal(listed.kind, 'x');
  assert.equal(listed.hub, undefined);
  assert.equal(listed.linkCount, 2);
  assert.equal(present(marker).kind, 'note');
  assert.equal(present(`<p>我看到了 🐦 Posted on X 字样。</p><p>${link(status)}</p>`).kind, 'link');
  assert.equal(present(`<p><code>🐦 Posted on X</code></p><p>${link(status)}</p>`).kind, 'link');
  for (const url of [
    'https://twitter.com/example/status/42',
    'https://x.com/example',
    'https://x.com/example/status/',
    'https://x.com/example/status/not-a-number',
    'http://x.com/example/status/42',
    'https://x.com.evil.example/example/status/42',
    'https://mobile.x.com/example/status/42',
  ]) assert.notEqual(present(`${marker}<p>${link(url)}</p>`).kind, 'x', url);
  assert.equal(present(`${marker}<p>${link(status)}</p><img src="cover.png">`).kind, 'x');
  assert.equal(present(marker + `<p>${link(status)}</p>`, 'Top 2026').kind, 'pinned');
  assert.equal(present(star + `<p>${link(repository)}</p>${marker}<p>${link(status)}</p>`).kind, 'star');
});

test('publish and weekly markers keep every related article as a hub', () => {
  const articles = `<ul>
    <li><a href="/posts/2026/contract-testing/">契约测试</a></li>
    <li><a href="https://yindongliang.com/docs/agents/testing/">Agent 测试</a></li>
    <li><a href="https://yindongliang.com/posts/2026/weaving/">知识编织</a></li>
    <li><p><a href="https://yindongliang.com/weekly/2026/42/">Weekly 42</a> 同一张图上的周刊。</p></li>
  </ul><p>这些链接一起读，不收成一条主链接。</p>`;
  assert.deepEqual(present(`<p>📝 Published on site</p>${articles}`), {
    kind: 'publish', label: '站点发布', linkCount: 3, weekday: '星期二', hub: true,
    publishCount: 0, relatedCount: 3,
  });
  assert.deepEqual(present('<p>\n📰 Weekly published\n</p>' + articles), {
    kind: 'weekly', label: 'Weekly 发布', linkCount: 3, weekday: '星期二', hub: true,
    publishCount: 0, relatedCount: 3,
  });
  assert.equal(hubLinkLabel(0, 3), '3 条关联');
  const bare = present('<p>📝 Published on site</p>');
  assert.equal(bare.hub, true);
  assert.equal(bare.publishCount, 0);
  assert.equal(bare.relatedCount, 0);
  assert.equal(hubLinkLabel(0, 0), undefined);
  assert.equal(present(`<p>📝 Published on site</p>${articles}<img src="map.png"><pre>snippet</pre>`).kind, 'publish');
  assert.equal(present(`<p>今天 📝 Published on site 了。</p>${articles}`).kind, 'link');
  assert.equal(present(`<p><code>📰 Weekly published</code></p>${articles}`).kind, 'link');
  assert.equal(present(articles).kind, 'link');
  assert.equal(present(`<p>📝 Published on site</p><p>📰 Weekly published</p>${articles}`).kind, 'publish');
  assert.equal(present(`<p>📝 Published on site</p>${articles}`, 'Top 2026').hub, undefined);
  assert.equal(present(star + `<p>${link(repository)}</p><p>📝 Published on site</p>${articles}`).kind, 'star');
  assert.equal(present(`<p>📝 Published on site</p>${articles}`).linksOnly, undefined);
});

test('a hub separates the primary publish URL from related list links', () => {
  const primary = 'https://yindongliang.com/docs/Cloudflare/AI-Agents/cloudflare-agents-sdk-guide/';
  const related = [
    ['https://yindongliang.com/docs/Frontend/TanStack/tanstack-ai-vs-ai-sdk/', 'TanStack AI 1.0 与 AI SDK 7：机制、能力与工程选型'],
    ['https://yindongliang.com/docs/Cloudflare/workflows-api-and-recovery/', 'Workflows：实例、步骤、事件与恢复 API 实战'],
  ];
  const html = `<p>📝 Published on site</p><p>${link(primary)}</p>` +
    '<p>用工单 T-42 串起 Cloudflare Agents SDK。</p><ul>' +
    related.map(([href, label]) => `<li>${link(href, label)} — 相邻说明</li>`).join('') +
    '</ul>';
  const published = present(html);
  assert.deepEqual(published, {
    kind: 'publish', label: '站点发布', linkCount: 3, weekday: '星期二', hub: true,
    publishCount: 1, relatedCount: 2,
  });
  assert.equal(hubLinkLabel(published.publishCount, published.relatedCount), '1 篇发布 · 2 条关联');
  const weekly = present(`<p>📰 Weekly published</p><p>${link('https://yindongliang.com/weekly/2026/42/')}</p>` +
    `<ul><li>${link(related[0][0], related[0][1])}</li></ul>`);
  assert.equal(weekly.kind, 'weekly');
  assert.equal(weekly.publishCount, 1);
  assert.equal(weekly.relatedCount, 1);
  assert.equal(hubLinkLabel(weekly.publishCount, weekly.relatedCount), '1 篇发布 · 1 条关联');

  const only = present(`<p>📝 Published on site</p><p>${link(primary)}</p><p>只有当天这一篇。</p>`);
  assert.equal(only.publishCount, 1);
  assert.equal(only.relatedCount, 0);
  assert.equal(hubLinkLabel(only.publishCount, only.relatedCount), '1 篇发布');

  const repeated = present(`<p>📝 Published on site</p><p>${link(primary)}</p><ul><li>${link(primary, '同一篇')}</li><li>${link(related[1][0], related[1][1])}</li></ul>`);
  assert.equal(repeated.linkCount, 2);
  assert.equal(repeated.publishCount, 1);
  assert.equal(repeated.relatedCount, 1);
  assert.equal(hubLinkLabel(2, 4), '2 篇发布 · 4 条关联');

  const nested = present(`<p>📝 Published on site</p><p>${link(primary)}</p><ul><li>延伸<ol><li>${link(related[0][0], related[0][1])}</li></ol></li></ul>`);
  assert.equal(nested.publishCount, 1);
  assert.equal(nested.relatedCount, 1);

  const hidden = present(`<p>📝 Published on site</p><pre><ul><li>${link('https://example.com/secret', 'secret')}</li></ul></pre><p>${link(primary)}</p>`);
  assert.equal(hidden.linkCount, 1);
  assert.equal(hidden.publishCount, 1);
  assert.equal(hidden.relatedCount, 0);
  assert.equal(present(`<p>📝 Published on site</p><p>${link(primary)}</p><ul><li>${link('/posts/older/', '站内旧文')}</li></ul>`).relatedCount, 0);
});

test('official markers on headings keep their kinds after anchor hashes are removed', () => {
  const status = 'https://x.com/example/status/42';
  const articles = `<ul><li>${link('https://example.com/post', '文章')}</li></ul>`;
  const cases = [
    [`<h3>⭐ Starred Github Repo</h3><p>${link(repository)}</p>`, 'star', 'GitHub Star'],
    [`<h3 id="star"><a class="anchor" href="#star">#</a>⭐ Starred Github Repo</h3><p>${link(repository)}</p>`, 'star', 'GitHub Star'],
    [`<h1>🐦 Posted on X</h1><p>${link(status)}</p>`, 'x', 'X 发布'],
    [`<h6 id="post">🐦 Posted on X<a class="anchor" href="#post">#</a></h6><p>${link(status)}</p>`, 'x', 'X 发布'],
    [`<h2>\n📝 Published on site\n</h2>${articles}`, 'publish', '站点发布'],
    [`<h4>📰 Weekly published</h4>${articles}`, 'weekly', 'Weekly 发布'],
    [`<h5 id="weekly">📰 Weekly published #</h5>${articles}`, 'weekly', 'Weekly 发布'],
  ];
  for (const [html, kind, label] of cases) {
    const presentation = present(html);
    assert.equal(presentation.kind, kind, html);
    assert.equal(presentation.label, label, html);
  }
  assert.equal(present(`<h3>⭐ Starred Github Repo</h3><p>${link(repository)}</p>`).hub, undefined);
  assert.equal(present('<h3>⭐ Starred Github Repo</h3>').kind, 'note');
  assert.equal(present('<h3>🐦 Posted on X</h3>').kind, 'note');
  const published = present(`<h2 id="pub"><a class="anchor" href="#pub">#</a>📝 Published on site</h2><p>${link('https://example.com/post')}</p>`);
  assert.equal(published.kind, 'publish');
  assert.equal(published.hub, true);
  assert.equal(published.publishCount, 1);
  assert.equal(present(`<h3>我看到了 ⭐ Starred Github Repo 字样。</h3><p>${link(repository)}</p>`).kind, 'repository');
  assert.equal(present(`<h3><code>📰 Weekly published</code></h3>${articles}`).kind, 'link');
  assert.equal(present(`<p>今天 📝 Published on site 了。</p>${articles}`).kind, 'link');
});

test('an exact Liked on X marker with a status link is an X like, below posts and stars', () => {
  const marker = '<p>❤️ Liked on X</p>';
  const status = 'https://x.com/example/status/1234567890123456789';
  assert.deepEqual(present(`${marker}<p>${link(status)}</p>`), {
    kind: 'like', label: 'X 点赞', linkCount: 1, weekday: '星期二',
  });
  const heading = present(`<h3 id="liked"><a class="anchor" href="#liked">#</a>❤️ Liked on X</h3><p>\n${link(status)}\n</p>`);
  assert.equal(heading.kind, 'like');
  assert.equal(heading.label, 'X 点赞');
  assert.equal(heading.hub, undefined);
  assert.equal(heading.linksOnly, undefined);
  assert.equal(present(`<h3>❤️ Liked on X<a class="anchor" href="#liked">#</a></h3><p>${link(`${status}?s=20`)}</p>`).kind, 'like');
  assert.equal(present(marker).kind, 'note');
  assert.equal(present('<h3>❤️ Liked on X</h3>').kind, 'note');
  assert.equal(present(`${marker}<p>${link('https://example.com/not-status')}</p>`).kind, 'link');
  assert.equal(present(`${marker}<p>${link('https://twitter.com/example/status/42')}</p>`).kind, 'link');
  assert.equal(present(`<p>我看到了 ❤️ Liked on X 字样。</p><p>${link(status)}</p>`).kind, 'link');
  assert.equal(present(`<h3>今天的 ❤️ Liked on X</h3><p>${link(status)}</p>`).kind, 'link');
  assert.equal(present(`<p><code>❤️ Liked on X</code></p><p>${link(status)}</p>`).kind, 'link');
  assert.equal(present(`<pre><p>❤️ Liked on X</p><p>${link(status)}</p></pre>`).kind, 'code');
  assert.equal(present(`<p>🐦 Posted on X</p><p>${link(status)}</p>${marker}`).kind, 'x');
  assert.equal(present(`<p>🐦 Posted on X</p><p>${link(status)}</p>${marker}`).label, 'X 发布');
  assert.equal(present(`${marker}<p>${link(status)}</p><p>⭐ Starred Github Repo</p><p>${link(repository)}</p>`).kind, 'star');
  assert.equal(present(`${marker}<p>${link(status)}</p><p>📝 Published on site</p>`).kind, 'like');
  assert.equal(present(`${marker}<p>${link(status)}</p><p>📰 Weekly published</p>`).kind, 'like');
  assert.equal(present(`${marker}<p>${link(status)}</p>`, 'Top 2026').kind, 'pinned');
});

test('entry titles are marked only on exact official marker elements', () => {
  const entry = [
    '<h3 id="liked"><a class="anchor" href="#liked">#</a>❤️ Liked on X</h3>',
    `<p>${link('https://x.com/example/status/42')}</p>`,
    '<p>⭐ Starred Github Repo</p>',
    `<p>${link(repository)}</p>`,
  ].join('\n');
  assert.equal(markTimelineEntryTitles(entry), entry
    .replace('<h3 id="liked">', '<h3 id="liked" data-timeline-entry-title="">')
    .replace('<p>⭐ Starred Github Repo</p>', '<p data-timeline-entry-title="">⭐ Starred Github Repo</p>'));
  assert.equal(
    markTimelineEntryTitles('<p>\n📝 Published on site\n</p>'),
    '<p data-timeline-entry-title="">\n📝 Published on site\n</p>',
  );
  assert.equal(
    markTimelineEntryTitles('<h3 id="post">🐦 Posted on X<a class="anchor" href="#post">#</a></h3>'),
    '<h3 id="post" data-timeline-entry-title="">🐦 Posted on X<a class="anchor" href="#post">#</a></h3>',
  );
  const untouched = [
    '<p>我看到了 ⭐ Starred Github Repo 字样。</p>',
    '<h3>今天 🐦 Posted on X</h3>',
    '<p><code>❤️ Liked on X</code></p>',
    '<pre><h3>📰 Weekly published</h3></pre>',
    '<p>关联阅读</p>',
    '<p title="⭐ Starred Github Repo">正文</p>',
    '<h3>❤️ Liked on X 补充</h3>',
  ];
  for (const html of untouched) assert.equal(markTimelineEntryTitles(html), html, html);
  const both = '<p>🐦 Posted on X</p><h4 id="w"><a class="anchor" href="#w">#</a>📰 Weekly published</h4>';
  assert.equal(
    markTimelineEntryTitles(both),
    '<p data-timeline-entry-title="">🐦 Posted on X</p><h4 id="w" data-timeline-entry-title=""><a class="anchor" href="#w">#</a>📰 Weekly published</h4>',
  );
  const hub = '<p>📝 Published on site</p><p>关联阅读</p><ul></ul>';
  assert.equal(
    markHubRelatedCaption(markTimelineEntryTitles(hub)),
    '<p data-timeline-entry-title="">📝 Published on site</p><p data-timeline-related-caption="">关联阅读</p><ul></ul>',
  );
});

test('an authored 关联阅读 caption is marked only when it introduces a list', () => {
  const entry = [
    '<p>📝 Published on site</p>',
    `<p>${link('https://example.com/post')}</p>`,
    '<p>当天说明。</p>',
    '<p>关联阅读</p>',
    `<ul><li>${link('https://example.com/related', '相关')}</li></ul>`,
  ].join('\n');
  assert.equal(markHubRelatedCaption(entry), entry.replace('<p>关联阅读</p>', '<p data-timeline-related-caption="">关联阅读</p>'));
  assert.equal(markHubRelatedCaption('<p>\n关联阅读\n</p>\n<ul></ul>'), '<p data-timeline-related-caption="">\n关联阅读\n</p>\n<ul></ul>');
  assert.equal(
    markHubRelatedCaption('<h3 id="rel">关联阅读</h3><ol><li>延伸</li></ol>'),
    '<h3 id="rel" data-timeline-related-caption="">关联阅读</h3><ol><li>延伸</li></ol>',
  );
  assert.equal(
    markHubRelatedCaption('<h2 id="rel"><a class="anchor" href="#rel">#</a>关联阅读</h2><ul></ul>'),
    '<h2 id="rel" data-timeline-related-caption=""><a class="anchor" href="#rel">#</a>关联阅读</h2><ul></ul>',
  );
  const untouched = [
    '<p>说明里提到关联阅读。</p><ul><li>不是标题</li></ul>',
    '<p>关联阅读</p><p>然后才是列表</p><ul><li>a</li></ul>',
    '<pre><code><p>关联阅读</p><ul></ul></code></pre>',
    '<p title="关联阅读">正文</p><ul></ul>',
    '<p>关联阅读：</p><ul></ul>',
  ];
  for (const html of untouched) assert.equal(markHubRelatedCaption(html), html, html);
  const both = '<p>关联阅读</p><ul></ul><h4>关联阅读</h4><ol></ol>';
  assert.equal(markHubRelatedCaption(both), '<p data-timeline-related-caption="">关联阅读</p><ul></ul><h4 data-timeline-related-caption="">关联阅读</h4><ol></ol>');
});

test('an exact standalone Star marker and a repository link classify a mixed daily group', () => {
  const html = '<blockquote>Agent 整理说明</blockquote>' + star +
    `<p>${link(repository)}</p><p>第一个项目含 <code>API</code> 和图片功能说明。</p>` +
    star + `<p>${link('https://github.com/example/another')}</p><p>当日随记。</p>`;
  assert.deepEqual(present(html), {kind: 'star', label: 'GitHub Star', linkCount: 2, weekday: '星期二'});
  assert.equal(present(`<p>我看到了 ⭐ Starred Github Repo 字样。</p><p>${link(repository)}</p>`).kind, 'repository');
  assert.equal(present(`${star}<p>${link('https://github.com/settings/profile')}</p>`).kind, 'link');
  assert.equal(present(star).kind, 'note');
});

test('only standalone canonical repository URLs select the repository presentation', () => {
  assert.equal(present(`<p>\n${link(repository)}\n</p>`).kind, 'repository');
  assert.equal(present(`<p>${link(repository + '/')}</p>`).kind, 'repository');
  for (const html of [
    `<p>参考 ${link(repository, 'GitHub 源码')}。</p>`,
    `<p>${link(repository, 'GitHub 源码')}</p>`,
    `<p><code>附录</code>${link(repository)}</p>`,
    `<p>${link('https://github.com/example/project/tree/main')}</p>`,
    `<p>${link('https://github.com/example/project?tab=readme-ov-file')}</p>`,
    `<p>${link('https://github.com/example/project#readme')}</p>`,
    `<p>${link('https://github.com/settings/profile')}</p>`,
    `<p>${link('https://github.com/orgs/example')}</p>`,
    `<p>${link('https://github.com/org/example')}</p>`,
    `<p>${link('https://github.com/marketplace/actions')}</p>`,
    `<p>${link('https://github.com/example')}</p>`,
    `<p>${link('https://github.com.evil.example/example/project')}</p>`,
    `<p>${link('https://www.github.com/example/project')}</p>`,
    `<p>${link('http://github.com/example/project')}</p>`,
  ]) assert.equal(present(html).kind, 'link', html);
});

test('actual media, image and code structures take priority over ordinary links', () => {
  const repo = `<p>${link(repository)}</p>`;
  assert.equal(present(repo + '<video src="clip.mp4"></video><img src="cover.png"><pre>sample</pre>').kind, 'media');
  assert.equal(present(repo + '<audio src="clip.mp3"></audio>').kind, 'media');
  assert.equal(present(repo + '<iframe src="https://example.com/embed"></iframe>').kind, 'media');
  assert.equal(present(repo + '<img src="cover.png"><pre>sample</pre>').kind, 'image');
  assert.equal(present(repo + '<pre><code>sample()</code></pre>').kind, 'code');
  assert.equal(present('<p>Image 和 Video API 用 <code>source</code> 配置。</p>').kind, 'note');
  assert.equal(present('<p>&lt;img src="image.png"&gt;</p>').kind, 'note');
  assert.equal(present('<pre>&lt;video&gt;example&lt;/video&gt;</pre>').kind, 'code');
});

test('standalone YouTube video, channel and playlist URLs identify media while preserving group priorities', () => {
  for (const url of [
    'https://www.youtube.com/@HungyiLeeNTU', 'https://www.youtube.com/@AndrejKarpathy',
    'https://youtube.com/channel/UCexample/videos', 'https://www.youtube.com/user/example',
    'https://m.youtube.com/watch?v=abcdefghijk', 'https://youtu.be/abcdefghijk?t=20',
    'https://www.youtube.com/shorts/abcdefghijk', 'https://www.youtube.com/live/abcdefghijk',
    'https://www.youtube.com/playlist?list=PL_example',
  ]) assert.equal(present(`<p>${link(url)}</p>`).kind, 'media', url);
  const channel = `<p>${link('https://www.youtube.com/@HungyiLeeNTU')}</p>`;
  assert.equal(present(channel, 'Top 2026').kind, 'pinned');
  assert.equal(present(star + `<p>${link(repository)}</p>` + channel).kind, 'star');
});

test('ordinary YouTube references, unrelated paths and lookalike domains do not identify media', () => {
  const channel = 'https://www.youtube.com/@HungyiLeeNTU';
  for (const html of [
    `<p>参考 ${link(channel)}。</p>`, `<p>${link(channel, '课程频道')}</p>`,
    `<p>${link('https://youtube.com.evil.example/@channel')}</p>`,
    `<p>${link('https://video.youtube.com/@channel')}</p>`,
    `<p>${link('https://www.youtube.com/')}</p>`,
    `<p>${link('https://www.youtube.com/account')}</p>`,
    `<p>${link('https://www.youtube.com/results?search_query=video')}</p>`,
    `<p>${link('https://www.youtube.com/watch')}</p>`,
    `<p>${link('https://www.youtube.com/playlist')}</p>`,
    `<p>${link('https://youtu.be/')}</p>`,
    `<p>${link('https://example.com/')}</p><p>视频基础设施平台，支持 YouTube。</p>`,
  ]) assert.equal(present(html).kind, 'link', html);
  assert.equal(present(`<code><p>${link(channel)}</p></code>`).kind, 'note');
});

test('code, scripts, styles, comments and templates do not supply markers or links', () => {
  const hidden = `${star}<p>${link(repository)}</p><img src="example.png">`;
  for (const tag of ['code', 'script', 'style', 'template']) {
    const presentation = present(`<${tag}>${hidden}</${tag}>`);
    assert.equal(presentation.kind, 'note', tag);
    assert.equal(presentation.linkCount, 0, tag);
  }
  assert.equal(present(`<!-- ${hidden} -->`).kind, 'note');
  assert.equal(present(`<pre>${hidden}</pre>`).linkCount, 0);
  assert.equal(present(`<p><code>⭐ Starred Github Repo</code></p><p>${link(repository)}</p>`).kind, 'repository');
});

test('external link counts use valid HTTP URLs and deduplicate normalized destinations', () => {
  const html = [
    link('https://EXAMPLE.com:443/'), link('https://example.com/'),
    link('http://example.com/'), link('https://example.com/page?a=1&amp;b=2'),
    link('/docs/example/'), link('#anchor'), link('mailto:reader@example.com'),
    link('javascript:alert(1)'), link('data:text/plain,example'), link('https://'),
    link('https://[invalid'), link('//example.com/path'),
  ].join('');
  assert.deepEqual(present(html), {kind: 'link', label: '链接收录', linkCount: 3, weekday: '星期二'});
  assert.equal(present('<p>https://example.com/ is plain text without a link.</p>').linkCount, 0);
});

test('pure text links allow ordinary paragraph and list wrappers without changing their content', () => {
  const html = `<!-- links -->\n<p>${link('https://example.com/')}<br>${link('http://example.org/', 'Example')}</p>` +
    `<ul><li>${link('https://example.com/')}</li></ul><ol><li><p>${link('http://example.org/')}</p></li></ol>`;
  assert.deepEqual(present(html), {
    kind: 'link', label: '链接收录', linkCount: 2, weekday: '星期二', linksOnly: true,
  });
  assert.equal(present(`<p>${link(repository)}</p>`).linksOnly, true);
  assert.equal(present(`<p>${link('https://www.youtube.com/@HungyiLeeNTU')}</p>`).linksOnly, true);
  assert.equal(present(html, 'Top 2026').linksOnly, undefined);
  assert.equal(present(star + `<p>${link(repository)}</p>`).linksOnly, undefined);
});

test('descriptions, richer content, empty labels and non-HTTP links exclude the pure-link layout', () => {
  const valid = `<p>${link('https://example.com/')}</p>`;
  for (const extra of [
    '<p>附上一句介绍。</p>', '说明文字', '<ul><li>说明</li></ul>',
    '<img src="cover.png">', '<video src="clip.mp4"></video>',
    '<pre>sample</pre>', '<p><code>API</code></p>', '<blockquote></blockquote>',
    '<script>console.log("example")</script>', '<style>p {color: red}</style>',
    `<p>${link('javascript:alert(1)')}</p>`, `<p>${link('mailto:reader@example.com')}</p>`,
    `<p>${link('/docs/example/')}</p>`, `<p>${link('https://')}</p>`,
    `<p>${link('https://example.org/', '')}</p>`, `<p>${link('https://example.org/', '  ')}</p>`,
    '<a>无目标</a>', `<p>${link('https://example.org/', '<code>Example</code>')}</p>`,
  ]) {
    const presentation = present(valid + extra);
    assert.equal(Object.hasOwn(presentation, 'linksOnly'), false, extra);
  }
  for (const html of ['', ' \n<!-- empty --><p><br></p>', '<p>https://example.com/</p>']) {
    assert.equal(present(html).linksOnly, undefined, html);
  }
});

test('weekdays use strictly valid UTC calendar dates without overflow', () => {
  assert.equal(present('', '2024-02-29').weekday, '星期四');
  assert.equal(present('', '2026-09-06').weekday, '星期日');
  for (const label of [
    '2026-02-29', '2026-02-30', '2026-04-31', '2026-13-01', '2026-00-01',
    '2026-01-00', '2026-01-32', '2026-9-08', '2026-09-8', '2026-09-08 extra',
    ' 2026-09-08', '0000-01-01', 'Top 2026',
  ]) assert.equal(present('', label).weekday, undefined, label);
});

test('presentation leaves the authored HTML and heading unchanged', () => {
  const item = Object.freeze({label: '2026-09-08', html: `<p>${link(repository)}</p><p>原文。</p>`});
  const before = {...item};
  getTimelinePresentation(item);
  assert.deepEqual(item, before);
});
