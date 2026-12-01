import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { assertPostsIndexHtml } from '../scripts/lib/posts-index-html.mjs';

const page = (overrides = {}) => ({
  id: '', source: '', url: '/', title: 'Test', kind: 'page', section: 'posts', type: 'posts', layout: '',
  date: '2026-01-01T00:00:00.000Z', lastmod: '2026-01-01T00:00:00.000Z', description: '', summary: '', html: '<p>Content</p>',
  headings: [], tags: [], categories: [], aliases: [], weight: 0, hidden: false, collapse: false, toc: true,
  image: '', link: '', redirect: false, parent: '/posts/', wordCount: 1, params: {}, ...overrides,
});

async function loadListing() {
  const result = await build({
    entryPoints: [new URL('../src/lib/post-listing.ts', import.meta.url).pathname],
    bundle: true, platform: 'node', format: 'esm', write: false,
  });
  return import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].text).toString('base64'));
}

async function loadSite(fixture) {
  const result = await build({
    entryPoints: [new URL('../src/lib/site.ts', import.meta.url).pathname], bundle: true, platform: 'node', format: 'esm', write: false,
    plugins: [{ name: 'fixture-content', setup(plugin) {
      plugin.onResolve({ filter: /\.generated\/content\.json$/ }, () => ({ path: 'content', namespace: 'fixture' }));
      plugin.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: JSON.stringify(fixture), loader: 'json' }));
    } }],
  });
  return import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].text).toString('base64'));
}

test('posts index keeps every article on one page and exposes newest-first year headings', async () => {
  const articles = [
    page({ id: 'new-a', url: '/posts/new-a/', title: 'New A', date: '2026-08-01T00:00:00.000Z' }),
    page({ id: 'new-b', url: '/posts/new-b/', title: 'New B', date: '2026-02-01T00:00:00.000Z' }),
    page({ id: 'weekly', url: '/weekly/1/', title: 'Weekly', type: 'weekly', section: 'weekly', parent: '/weekly/', date: '2025-06-01T00:00:00.000Z' }),
    page({ id: 'old', url: '/posts/old/', title: 'Old', date: '2024-05-01T00:00:00.000Z' }),
    page({ id: 'doc', url: '/docs/guide/', title: 'Guide', type: 'docs', section: 'docs', parent: '/docs/', date: '2026-12-01T00:00:00.000Z' }),
    ...Array.from({ length: 40 }, (_, index) => page({
      id: `y2023-${index}`, url: `/posts/y2023-${index}/`, title: `Note ${index}`,
      date: new Date(Date.UTC(2023, 0, 1, 0, 0, index)).toISOString(),
    })),
  ];
  const postsSection = page({ id: 'posts', source: '', url: '/posts/', kind: 'section', type: 'posts', section: 'posts', parent: '/', headings: [], toc: false });
  const fixture = {
    pages: [
      postsSection,
      page({ id: 'archives', source: '', url: '/archives/', kind: 'page', type: 'archives', section: 'archives', parent: '/' }),
      ...articles,
    ],
    tags: [], categories: [{ name: '2026', url: '/categories/2026/', pageIds: ['new-a', 'new-b'] }],
    diagnostics: { warnings: [], sourceCount: articles.length + 2 },
  };
  const site = await loadSite(fixture);
  const views = site.buildViews();
  const postsViews = views.filter((view) => view.page.url === '/posts/' || view.page.url.startsWith('/posts/page/'));
  assert.deepEqual(postsViews.map((view) => view.page.url), ['/posts/']);
  assert.equal(postsViews[0].pagination, undefined);
  assert.equal(postsViews[0].page.toc, true);
  assert.deepEqual(postsViews[0].entries.map((entry) => entry.id), ['new-a', 'new-b', 'weekly', 'old', ...Array.from({ length: 40 }, (_, index) => `y2023-${39 - index}`)]);
  assert.deepEqual(postsViews[0].page.headings, [
    { depth: 2, slug: '2026', text: '2026' },
    { depth: 2, slug: '2025', text: '2025' },
    { depth: 2, slug: '2024', text: '2024' },
    { depth: 2, slug: '2023', text: '2023' },
  ]);
  const listing = await loadListing();
  const yearToc = listing.postYearTocItems(postsViews[0].entries);
  assert.deepEqual(yearToc, [
    { href: '#2026', label: '2026', count: 2 },
    { href: '#2025', label: '2025', count: 1 },
    { href: '#2024', label: '2024', count: 1 },
    { href: '#2023', label: '2023', count: 40 },
  ]);
  assert.equal(yearToc.reduce((sum, item) => sum + item.count, 0), postsViews[0].entries.length);
  assert.deepEqual(postsSection.headings, [], 'Year headings belong to the posts view, not the shared content page');
  const archive = views.find((view) => view.page.url === '/archives/');
  assert.equal(archive.pagination, undefined);
  assert.deepEqual(archive.page.headings, []);
  assert.deepEqual(views.find((view) => view.page.url === '/archives/2026/').entries.map((entry) => entry.id), ['doc', 'new-a', 'new-b']);
  assert.equal(views.some((view) => /^\/archives\/\d{4}\/page\//.test(view.page.url)), false);
});

test('posts year TOC uses the layout headings and archive years stay separate pages', () => {
  const toc = readFileSync(new URL('../src/components/book/PageToc.astro', import.meta.url), 'utf8');
  const content = readFileSync(new URL('../src/components/book/PageContent.astro', import.meta.url), 'utf8');
  const listingSource = readFileSync(new URL('../src/lib/post-listing.ts', import.meta.url), 'utf8');
  const showCategories = toc.match(/const showCategories = .*/)?.[0] ?? '';
  assert.equal(showCategories.includes('/posts/'), false);
  assert.match(toc, /const isPostIndex = page\.url === '\/posts\/'/);
  const postStart = toc.indexOf(': isPostIndex ?');
  const postBranch = toc.slice(postStart, toc.indexOf('showArchiveNav ?', postStart));
  assert.match(postBranch, /<nav id="TableOfContents" data-blog-posts-toc>/);
  assert.match(postBranch, /<TermList title="Posts" total=\{postTotal\} items=\{postYearItems\} \/>/);
  assert.doesNotMatch(postBranch, /HeadingTree/);
  assert.match(toc, /const postYearItems = isPostIndex \? postYearTocItems\(view\.entries\) : \[\]/);
  assert.match(toc, /<HeadingTree nodes=\{headingTree\(page\.headings\)\} \/>/);
  assert.match(listingSource, /href: `#\$\{group\.key\}`/);
  assert.match(listingSource, /count: group\.pages\.length/);
  assert.match(toc, /showArchiveNav \? <nav data-blog-archive-toc>/);
  assert.match(toc, /href: archiveYearPath\(group\.year\)/);
  const postListStart = content.indexOf('isPostList || isLinksList');
  const postList = content.slice(postListStart, content.indexOf('</> : <>', postListStart));
  assert.match(postList, /<h2 class="text-\[dimgray\]" id=\{group\.key\} data-post-year=\{isPostList \? group\.key : undefined\}>\{group\.key\}<\/h2>/);
  assert.doesNotMatch(postList, /archiveYearPath|href=\{`\/archives\//);
});

const postsHtml = ({ tocHref = '#2026', extra = '', total = 3, counts = [2, 1] } = {}) => `<!doctype html><html><body>
  <h2 class="text-[dimgray]" id="2026" data-post-year="2026">2026</h2>
  <div class="posts"><div class="post"></div><div class="post"></div></div>
  <h2 class="text-[dimgray]" id="2024" data-post-year="2024">2024</h2>
  <div class="posts"><div class="post"></div></div>
  <nav id="TableOfContents" data-blog-posts-toc><strong>Posts<sup>${total}</sup></strong><ul>
    <li><a href="${tocHref}">2026</a><span>${counts[0]}</span></li><li><a href="#2024">2024</a><span>${counts[1]}</span></li>
  </ul></nav>
  <aside class="book-toc"><nav data-blog-posts-toc><strong>Posts<sup>${total}</sup></strong><ul>
    <li><a href="${tocHref}">2026</a><span>${counts[0]}</span></li><li><a href="#2024">2024</a><span>${counts[1]}</span></li>
  </ul></nav></aside>
  ${extra}
</body></html>`;

test('rendered posts index HTML keeps year anchors aligned with the right-hand TOC', () => {
  assert.doesNotThrow(() => assertPostsIndexHtml(postsHtml(), 3));
  assert.throws(() => assertPostsIndexHtml(postsHtml({ tocHref: '/archives/2026/' }), 3), /scrolls to the matching heading|stays on this page/);
  assert.throws(() => assertPostsIndexHtml(postsHtml({ total: 9 }), 3), /total is the sum/);
  assert.throws(() => assertPostsIndexHtml(postsHtml({ counts: [9, 1], total: 10 }), 3), /matches the articles/);
  assert.throws(() => assertPostsIndexHtml(postsHtml({ extra: '<a href="/posts/page/2/">2</a>' }), 3), /must not render pagination/);
  assert.throws(() => assertPostsIndexHtml(postsHtml(), 2), /renders every article|sits under a year heading/);
});
