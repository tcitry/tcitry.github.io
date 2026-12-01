import assert from 'node:assert/strict';
import { parse } from 'parse5';

const attributes = (node) => Object.fromEntries((node.attrs || []).map(({ name, value }) => [name, value]));
const descendants = (node) => [node, ...(node.childNodes || []).flatMap(descendants)];

/** `/posts/` is one page: every article is grouped under a year heading, and the TOC scrolls to that `#id`. */
export function assertPostsIndexHtml(html, entryCount) {
  assert.equal(typeof entryCount === 'number' && entryCount > 0, true, 'Posts index lists every post and weekly on one page');
  assert.doesNotMatch(html, /href="\/posts\/page\//, 'Posts index must not render pagination');
  const yearAttrs = [...html.matchAll(/<h2\b([^>]*)>/g)].map((match) => match[1]).filter((attrs) => /\bdata-post-year="\d{4}"/.test(attrs));
  const years = yearAttrs.map((attrs) => /\bdata-post-year="(\d{4})"/.exec(attrs)[1]);
  assert.ok(years.length > 0, 'Posts index groups articles under year headings');
  assert.deepEqual(years, [...years].sort((a, b) => b.localeCompare(a)), 'Post years are newest first');
  for (const attrs of yearAttrs) {
    const year = /\bdata-post-year="(\d{4})"/.exec(attrs)[1];
    assert.match(attrs, new RegExp(`(?:^|\\s)id="${year}"(?:\\s|$)`), `Year heading must anchor #${year}`);
  }
  const postTocs = [...html.matchAll(/<nav\b[^>]*\bdata-blog-posts-toc(?=[\s=>])[^>]*>([\s\S]*?)<\/nav>/g)];
  assert.ok(postTocs.length > 0, 'Posts index passes year headings to the table of contents');
  for (const [, navigation] of postTocs) {
    const hrefs = [...navigation.matchAll(/<a\b[^>]*\bhref="#(\d{4})"/g)].map((match) => match[1]);
    assert.deepEqual(hrefs, years, 'Each TOC year scrolls to the matching heading');
    assert.doesNotMatch(navigation, /href="\/(?:archives|categories)\/\d{4}\//, 'Posts year TOC stays on this page');
  }
  const postRows = descendants(parse(html)).filter((node) => node.tagName === 'div' && attributes(node).class?.split(/\s+/).includes('post'));
  assert.equal(postRows.length, entryCount, 'Posts index renders every article, without a year page split');
}
