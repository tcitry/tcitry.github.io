import assert from 'node:assert/strict';
import test from 'node:test';
import { pageFingerprint } from '../scripts/lib/indexnow-pages.mjs';

test('IndexNow ignores build noise but tracks content, links, code whitespace and listing changes', () => {
  const page = {title:'A', html:'<p><a href="/a/">go</a></p>', lastmod:'2026-01-01'};
  const hash = pageFingerprint(page);
  assert.equal(hash, pageFingerprint({...page, html:'<p class="v2">\n<a href="/a/">go</a></p>', lastmod:'2026-02-01'}));
  for (const change of [{title:'B'}, {html:'<a href="/b/">go</a>'}, {html:'changed'}, {image:'/other.png'}]) {
    assert.notEqual(hash, pageFingerprint({...page,...change}));
  }
  assert.notEqual(pageFingerprint({html:'<pre>x</pre>'}), pageFingerprint({html:'<pre> x</pre>'}));
  assert.notEqual(pageFingerprint(page, ['/a/']), pageFingerprint(page, ['/a/','/b/']));
});

test('standalone Labs and demo pages track visible text, not bundles', () => {
  const hash = html => pageFingerprint(undefined, undefined, html);
  assert.equal(hash('<title>A</title><script src="1.js"></script>'), hash('<title>A</title><script src="2.js"></script>'));
  assert.notEqual(hash('<main>one</main>'), hash('<main>two</main>'));
  assert.notEqual(hash('<title>A</title>'), hash('<title>B</title>'));
});
