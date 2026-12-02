import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

const result = await build({
  entryPoints: [new URL('../src/lib/related-posts.ts', import.meta.url).pathname],
  bundle: true, platform: 'node', format: 'esm', write: false,
});
const { getRelatedPosts, getRelatedPostsAnchor, relatedFeedHref } = await import(
  'data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].text).toString('base64')
);
const post = (id, overrides = {}) => ({
  id, url: `/posts/${id}/`, title: id, kind: 'page', type: 'posts', section: 'posts',
  date: '2025-01-01', tags: ['Astro'], categories: ['2025'], headings: [],
  hidden: false, redirect: false, params: {}, ...overrides,
});

test('related posts prefer shared topics, then publication date, with stable ties', () => {
  const current = post('current', { tags: ['Astro', 'Blog'] });
  const both = post('two-topics', { tags: ['Blog', 'Astro'], date: '2020-01-01' });
  const newer = post('newer', { date: '2026-01-01' });
  const a = post('a');
  const b = post('b');
  const candidates = [b, current, newer, a, both];
  assert.deepEqual(getRelatedPosts(current, candidates).map((p) => p.id), ['two-topics', 'newer', 'a', 'b']);
  assert.deepEqual(getRelatedPosts(current, [...candidates].reverse()), getRelatedPosts(current, candidates));
  assert.deepEqual(candidates.map((p) => p.id), ['b', 'current', 'newer', 'a', 'two-topics'], 'Do not mutate the shared content collection');
});

test('editorial labels and publication years do not create unrelated recommendations', () => {
  const current = post('current', { tags: ['Astro', 'Recommended', 'ByAI'] });
  const unrelated = post('unrelated', { tags: ['Swift', 'Recommended', 'ByAI'] });
  const sameYear = post('same-year', { tags: [] });
  assert.deepEqual(getRelatedPosts(current, [unrelated, sameYear]), []);
  assert.deepEqual(getRelatedPosts(post('untagged', { tags: ['Recommended'] }), [current]), []);
});

test('specific shared subjects rank above a common tag when overlap counts tie', () => {
  const current = post('current', { tags: ['Blog', 'Life'] });
  const blog = post('blog', { tags: ['Blog'], date: '2015-01-01' });
  const life = Array.from({ length: 7 }, (_, i) => post(`life-${i}`, { tags: ['Life'], date: '2026-01-01' }));
  const related = getRelatedPosts(current, [...life, blog]);
  assert.equal(related[0].id, 'blog', 'A recent general-interest article must not displace the specific shared topic');
  assert.equal(related.length, 8);
});

test('topic spelling is normalized and repeated tags do not inflate relevance', () => {
  const current = post('current', { tags: ['ASTRO', 'Blog'] });
  const repeated = post('repeated', { tags: ['astro', ' Astro ', 'ＡＳＴＲＯ'], date: '2026-01-01' });
  const both = post('both', { tags: ['astro', 'blog'], date: '2020-01-01' });
  assert.deepEqual(getRelatedPosts(current, [repeated, both]).map((p) => p.id), ['both', 'repeated']);
});

test('public posts and docs are eligible, including posts stored inside docs', () => {
  const current = post('current');
  const docs = post('docs', { type: 'docs', url: '/docs/Git/hooks/' });
  const excluded = [
    current, post('same-url', { url: current.url }),
    post('section', { kind: 'section' }), post('hidden', { hidden: true }),
    post('draft', { params: { draft: true } }), post('string-draft', { params: { draft: 'true' } }),
    post('redirect', { redirect: true }),
  ];
  const visible = post('nested', { section: 'docs' });
  assert.deepEqual(getRelatedPosts(current, [...excluded, visible, docs]).map((item) => item.id), ['docs', 'nested']);
  for (const page of excluded.filter((item) => item !== current && item.url !== current.url)) {
    assert.deepEqual(getRelatedPosts(page, [visible]), [], `No related section for ${page.id}`);
  }
});

test('docs pages recommend shared topics first, then the same top-level section', () => {
  const current = post('rate', { type: 'docs', url: '/docs/Cloudflare/rate/', tags: ['Workers'], date: '2024-01-01' });
  const topic = post('workers-post', { url: '/posts/workers/', tags: ['Workers'], date: '2020-01-01' });
  const sibling = post('durable', { type: 'docs', url: '/docs/Cloudflare/durable/', tags: ['Durable'], date: '2026-01-01' });
  const apple = post('swift', { type: 'docs', url: '/docs/Apple/SwiftUI/view/', tags: ['SwiftUI'] });
  const app = post('privacy', { type: 'docs', url: '/docs/App/privacy/', tags: ['Privacy'] });
  assert.deepEqual(getRelatedPosts(current, [apple, app, sibling, topic]).map((item) => item.id), ['workers-post', 'durable']);
  const untagged = post('overview', { type: 'docs', url: '/docs/Cloudflare/overview/', tags: [] });
  assert.deepEqual(getRelatedPosts(untagged, [sibling, apple, app]).map((item) => item.id), ['durable']);
  assert.deepEqual(getRelatedPosts(apple, [app, sibling]).map((item) => item.id), []);
});

test('recommendations keep up to eight distinct documents', () => {
  const current = post('current');
  for (const [available, expected] of [[0, 0], [1, 1], [2, 2], [3, 3], [4, 4], [5, 5], [6, 6], [7, 7], [8, 8], [9, 8]]) {
    const candidates = Array.from({ length: available }, (_, i) => post(`post-${i}`));
    const duplicates = candidates.map((item, i) => post(`duplicate-${i}`, { url: item.url }));
    const related = getRelatedPosts(current, [...candidates, ...duplicates]);
    assert.equal(related.length, expected, `${available} unique candidates`);
    assert.equal(new Set(related.map((p) => p.url)).size, expected, 'Count unique URLs before choosing the grid size');
  }
});

test('article footers link to the section feed', () => {
  assert.equal(relatedFeedHref(post('note')), '/posts/index.xml');
  assert.equal(relatedFeedHref(post('doc', { type: 'docs' })), '/docs/index.xml');
  assert.equal(relatedFeedHref(post('week', { type: 'weekly' })), '/weekly/index.xml');
});

test('the related section anchor does not shadow an existing article heading', () => {
  const current = post('current', { headings: [{ slug: 'related-posts' }, { slug: 'related-posts-2-heading' }] });
  assert.equal(getRelatedPostsAnchor(current), 'related-posts-3');
  assert.equal(getRelatedPostsAnchor(post('plain')), 'related-posts');
});
