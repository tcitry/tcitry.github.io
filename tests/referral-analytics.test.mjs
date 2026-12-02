import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';

const result = await build({
  entryPoints: [new URL('../src/lib/project-analytics.ts', import.meta.url).pathname],
  bundle: true, platform: 'node', format: 'esm', write: false,
});
const { referralClickSource } = await import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].text).toString('base64'));

test('referral clicks recognize RSS, the HeroUI link, and the astro-book repository', () => {
  assert.equal(referralClickSource('/posts/index.xml'), 'rss');
  assert.equal(referralClickSource('https://yindongliang.com/docs/index.xml'), 'rss');
  assert.equal(referralClickSource('https://yindongliang.com/weekly/index.xml?utm=1'), 'rss');
  assert.equal(referralClickSource('https://link.heroui.com/2bA2quF'), 'heroui');
  assert.equal(referralClickSource('https://github.com/tcitry/astro-book'), 'github');
  assert.equal(referralClickSource('https://github.com/tcitry/astro-book/'), 'github');
  assert.equal(referralClickSource('https://github.com/tcitry/Blog'), undefined);
  assert.equal(referralClickSource('https://link.heroui.com/other'), undefined);
  assert.equal(referralClickSource('https://example.com/index.xml'), undefined);
});

test('referral clicks reuse the existing analytics helper and GA4 tag', () => {
  const helper = readFileSync(new URL('../src/lib/analytics.ts', import.meta.url), 'utf8');
  const script = readFileSync(new URL('../src/scripts/project-analytics.ts', import.meta.url), 'utf8');
  assert.match(helper, /referral_click/);
  assert.match(helper, /gtag\('event', 'referral_click'/);
  assert.match(script, /referralClickSource\(link\.href\)/);
  assert.match(script, /trackReferralClick\(source, link\.href\)/);
});
