import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';

async function loadListing() {
  const result = await build({
    entryPoints: [new URL('../src/lib/archive-listing.ts', import.meta.url).pathname],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
  });
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`);
}

const article = (index, overrides = {}) => ({
  kind: 'page',
  type: 'posts',
  date: '2026-01-01T00:00:00.000Z',
  id: String(index),
  ...overrides,
});

test('the archive cap note is the latest-200 line and only when the index is truncated', async () => {
  const listing = await loadListing();
  assert.equal(listing.ARCHIVE_PAGE_SIZE, 200);
  assert.equal(listing.ARCHIVE_INDEX_LIMIT_NOTE, '仅展示最新 200 篇');
  assert.equal(listing.archiveIndexLimitNote(Array.from({ length: 200 }, (_, index) => article(index))), undefined);
  assert.equal(listing.archiveIndexLimitNote(Array.from({ length: 201 }, (_, index) => article(index))), '仅展示最新 200 篇');
  const counted = listing.datedArchivePages([
    article(1),
    article(2, { type: 'docs' }),
    article(3, { type: 'weekly' }),
    article(4, { type: 'links' }),
    article(5, { kind: 'section' }),
    article(6, { date: '' }),
  ]);
  assert.deepEqual(counted.map((page) => page.id), ['1', '2', '3']);
});

test('the archive index footer is a cap note and yearly pages do not get it', () => {
  const source = readFileSync(new URL('../src/components/book/PageContent.astro', import.meta.url), 'utf8');
  assert.match(source, /const archiveLimitNote = isArchiveIndex \? archiveIndexLimitNote\(allPages\) : undefined;/);
  assert.match(source, /\{archiveLimitNote && <p class="text-\[dimgray\] \[font-size:small\]" data-archive-limit-note>\{archiveLimitNote\}<\/p>\}/);
  assert.equal(source.includes('newestYear'), false);
  assert.equal(source.includes('年全部'), false);
  const yearStart = source.indexOf(': isArchiveYear ?');
  const yearEnd = source.indexOf(': isPostList', yearStart);
  const yearBlock = source.slice(yearStart, yearEnd);
  assert.equal(yearBlock.includes('archiveLimitNote'), false);
  assert.equal(yearBlock.includes('data-archive-limit-note'), false);
});

test('build verification requires the cap note and rejects the retired year-all link', () => {
  const verify = readFileSync(new URL('../scripts/verify-build.mjs', import.meta.url), 'utf8');
  const deployment = readFileSync(new URL('../scripts/verify-deployment.mjs', import.meta.url), 'utf8');
  for (const source of [verify, deployment]) {
    assert.match(source, /仅展示最新 200 篇/);
    assert.match(source, /data-archive-limit-note/);
    assert.match(source, /查看\\s\*\\d\{4\}\\s\*年全部/);
  }
  assert.match(verify, /Year archive must list every article without the index cap note/);
  assert.match(deployment, /Year archives must not show the index cap note/);
});
