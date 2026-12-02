import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';

const bundled = await build({
  entryPoints: [new URL('../src/lib/tag-cloud-size.ts', import.meta.url).pathname],
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false,
});
const { tagCloudFontSize, TAG_CLOUD_MIN_FONT_PX, TAG_CLOUD_MAX_FONT_PX, TAG_CLOUD_COUNT_CAP } = await import(
  `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`,
);

test('tag cloud size floors tiny counts and caps huge ones', () => {
  assert.equal(TAG_CLOUD_MIN_FONT_PX, 12);
  assert.equal(TAG_CLOUD_MAX_FONT_PX, 70);
  assert.equal(TAG_CLOUD_COUNT_CAP, 800);
  for (const count of [Number.NaN, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY, -10, 0, 1]) {
    assert.equal(tagCloudFontSize(count), TAG_CLOUD_MIN_FONT_PX, `count ${count}`);
  }
  assert.equal(tagCloudFontSize(TAG_CLOUD_COUNT_CAP), TAG_CLOUD_MAX_FONT_PX);
  assert.equal(tagCloudFontSize(10_000), TAG_CLOUD_MAX_FONT_PX);
  assert.equal(tagCloudFontSize(1_000_000), TAG_CLOUD_MAX_FONT_PX);
});

test('sqrt scale separates a low-hundreds tag from a high-hundreds tag', () => {
  const examples = {
    1: 12,
    50: 25,
    154: 36,
    212: 41,
    352: 50,
    669: 65,
  };
  for (const [count, size] of Object.entries(examples)) {
    assert.equal(tagCloudFontSize(Number(count)), size);
  }
  const frontend = tagCloudFontSize(154);
  const swiftUi = tagCloudFontSize(212);
  const ai = tagCloudFontSize(133);
  const xcode = tagCloudFontSize(352);
  const byAi = tagCloudFontSize(669);
  assert.ok(byAi - frontend >= 20, `154 and 669 differ by only ${byAi - frontend}px`);
  assert.ok(byAi > xcode && xcode - swiftUi >= 8 && swiftUi > frontend && frontend >= ai);
  assert.equal(tagCloudFontSize(1), 12);

  let previous = tagCloudFontSize(1);
  for (let count = 2; count <= 2_000; count += 1) {
    const size = tagCloudFontSize(count);
    assert.ok(size >= previous && size >= TAG_CLOUD_MIN_FONT_PX && size <= TAG_CLOUD_MAX_FONT_PX, `count ${count} → ${size}`);
    previous = size;
  }
});

test('the tags page asks the sizing helper for each label', () => {
  const source = readFileSync(new URL('../src/components/book/PageContent.astro', import.meta.url), 'utf8');
  assert.match(source, /import \{ tagCloudFontSize \} from '\.\.\/\.\.\/lib\/tag-cloud-size'/);
  assert.match(source, /size: tagCloudFontSize\(term\.pageIds\.length\)/);
  assert.equal(source.includes('58 * count'), false);
  assert.equal(source.includes('cloudSize'), false);
});
