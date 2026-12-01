import assert from 'node:assert/strict';
import { parse, parseFragment } from 'parse5';

const attributes = (node) => Object.fromEntries((node.attrs || []).map(({ name, value }) => [name, value]));
const descendants = (node) => [node, ...(node.childNodes || []).flatMap(descendants)];
const textContent = (node) => descendants(node).filter((item) => item.nodeName === '#text').map((item) => item.value).join('').replace(/\s+/g, ' ').trim();

function postsByYear(html) {
  const counts = new Map();
  let year = '';
  for (const node of descendants(parse(html))) {
    if (node.tagName === 'h2') {
      const value = attributes(node)['data-post-year'];
      if (/^\d{4}$/.test(value || '')) {
        year = value;
        if (!counts.has(year)) counts.set(year, 0);
      }
      continue;
    }
    if (year && node.tagName === 'div' && attributes(node).class?.split(/\s+/).includes('post')) counts.set(year, counts.get(year) + 1);
  }
  return counts;
}

/** The posts TOC uses the same TermList header and right-aligned counts as Archives and Tags, with `#year` anchors. */
function assertPostsYearToc(navigation, years, counts) {
  const root = parseFragment(navigation);
  const strong = descendants(root).find((node) => node.tagName === 'strong');
  assert.ok(strong, 'Posts year TOC needs a summary header');
  const sup = (strong.childNodes || []).find((node) => node.tagName === 'sup');
  assert.ok(sup, 'Posts year TOC summary header needs a total count');
  const label = (strong.childNodes || []).filter((node) => node.nodeName === '#text').map((node) => node.value).join('').trim();
  assert.equal(label, 'Posts', 'Posts year TOC summary header is labeled Posts');
  assert.doesNotMatch(navigation, /href="\/(?:archives|categories)\/\d{4}\//, 'Posts year TOC stays on this page');
  const links = descendants(root).filter((node) => node.tagName === 'a' && /^#\d{4}$/.test(attributes(node).href || ''));
  assert.deepEqual(links.map((node) => attributes(node).href.slice(1)), years, 'Each TOC year scrolls to the matching heading');
  const rowCounts = links.map((link) => {
    const year = attributes(link).href.slice(1);
    let item = link.parentNode;
    while (item && item.tagName !== 'li') item = item.parentNode;
    const count = (item?.childNodes || []).find((node) => node.tagName === 'span');
    assert.ok(count, `Year ${year} needs a right-aligned count`);
    return Number(textContent(count));
  });
  assert.deepEqual(rowCounts, years.map((year) => counts.get(year)), 'Each TOC year count matches the articles under that heading');
  assert.equal(Number(textContent(sup)), rowCounts.reduce((sum, count) => sum + count, 0), 'Posts year TOC total is the sum of the year counts');
}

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
  const counts = postsByYear(html);
  assert.equal([...counts.values()].reduce((sum, count) => sum + count, 0), entryCount, 'Every posts index article sits under a year heading');
  const postTocs = [...html.matchAll(/<nav\b[^>]*\bdata-blog-posts-toc(?=[\s=>])[^>]*>([\s\S]*?)<\/nav>/g)];
  assert.ok(postTocs.length > 0, 'Posts index passes year headings to the table of contents');
  for (const [, navigation] of postTocs) assertPostsYearToc(navigation, years, counts);
  const postRows = descendants(parse(html)).filter((node) => node.tagName === 'div' && attributes(node).class?.split(/\s+/).includes('post'));
  assert.equal(postRows.length, entryCount, 'Posts index renders every article, without a year page split');
}
