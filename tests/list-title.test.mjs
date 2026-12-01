import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';

const bundled = await build({
  entryPoints: [new URL('../src/components/book/presentation.ts', import.meta.url).pathname],
  bundle: true, platform: 'node', format: 'esm', write: false,
});
const { articleItem } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64'));

const page = (overrides = {}) => ({
  id: 'overview', source: 'docs/Cloudflare/00-overview.md', url: '/docs/Cloudflare/00-overview/', title: 'Overview',
  kind: 'page', section: 'docs', type: 'docs', layout: '', date: '2026-01-02T00:00:00.000Z', lastmod: '2026-01-02T00:00:00.000Z',
  description: '', summary: '', html: '<p>Overview</p>', headings: [], tags: ['Recommended'], categories: ['2026'],
  aliases: [], weight: 0, hidden: false, collapse: false, toc: true, image: '', link: '', redirect: false,
  parent: '/docs/Cloudflare/', wordCount: 1, params: {}, ...overrides,
});

test('generic overview titles gain their directory and titles that already have context stay put', () => {
  assert.equal(articleItem(page(), []).label, 'Cloudflare Overview');
  assert.equal(articleItem(page({ title: 'overview' }), []).label, 'Cloudflare overview');
  assert.equal(articleItem(page({
    source: 'docs/Frontend/UI/00-overview.md', url: '/docs/Frontend/UI/00-overview/', parent: '/docs/Frontend/UI/',
  }), []).label, 'Frontend / UI Overview');
  assert.equal(articleItem(page({
    source: 'docs/Linux/DevOps/00-overview.md', url: '/docs/Linux/DevOps/00-overview/',
  }), []).label, 'Linux / DevOps Overview');
  assert.equal(articleItem(page({
    source: 'docs/Convex/00-overview.md', url: '/docs/Convex/00-overview/', title: '文档导航',
  }), []).label, 'Convex 文档导航');
  assert.equal(articleItem(page({
    source: 'docs/Linux/readme.md', url: '/docs/Linux/readme/', title: 'README',
  }), []).label, 'Linux README');
  assert.equal(articleItem(page({
    source: 'docs/Agents/CLI/00-overview.md', url: '/docs/Agents/CLI/cli-overview/', title: 'CLI Overview',
  }), []).label, 'CLI Overview');
  assert.equal(articleItem(page({
    source: 'docs/Skills/skills.md', url: '/docs/Skills/skills/', title: 'Skills Overview',
  }), []).label, 'Skills Overview');
  assert.equal(articleItem(page({
    source: 'docs/00-overview.md', url: '/docs/00-overview/', title: 'Overview',
  }), []).label, 'Overview');
  const original = page({ title: 'Install Docker', source: 'docs/Linux/install.md', url: '/docs/Linux/install/' });
  assert.equal(articleItem(original, []).label, 'Install Docker');
  assert.equal(original.title, 'Install Docker');
});

test('archive rows keep breadcrumbs, tags and recommendation badges while the article title stays unchanged', () => {
  const source = page();
  const item = articleItem(source, [{ name: 'Recommended', url: '/tags/Recommended/', pageIds: [source.id] }], { showBreadcrumb: true });
  assert.equal(item.label, 'Cloudflare Overview');
  assert.equal(item.breadcrumb, 'Cloudflare');
  assert.equal(source.title, 'Overview');
  assert.ok(item.badges.some((badge) => badge.label === 'R' && badge.href === '/tags/Recommended/'));
  assert.deepEqual(item.metadata.tags, [{ label: 'Recommended', href: '/tags/Recommended/' }]);
  const contextual = articleItem(page({ title: 'Skills Overview', source: 'docs/Skills/skills.md' }), [], { showBreadcrumb: true });
  assert.equal(contextual.label, 'Skills Overview');
  assert.equal(contextual.breadcrumb, 'Skills');
});

test('the separate recent archive page and tab are gone', async () => {
  await assert.rejects(readFile(new URL('../src/pages/archives/recent.astro', import.meta.url), 'utf8'));
  const navbar = await readFile(new URL('../src/components/book/TagsNavbar.astro', import.meta.url), 'utf8');
  assert.match(navbar, /label: 'All', href: '\/archives\/'/);
  assert.doesNotMatch(navbar, /archives\/recent/);
  assert.doesNotMatch(navbar, /最近更新/);
});
