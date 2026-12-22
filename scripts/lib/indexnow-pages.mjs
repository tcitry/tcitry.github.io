import { createHash } from 'node:crypto';
import { parseFragment } from 'parse5';

// Keep authored content and link destinations. Do not hash Astro chunk URLs,
// generated IDs or the whitespace between elements. Preserve code verbatim.
export function pageFingerprint(page, entries, standaloneHtml = '') {
  const fields = [page?.title, page?.description, page?.image, page?.link,
    page?.tags, page?.categories, page?.date, entries];
  function visit(node, inPre = false) {
    if (node.nodeName === '#text') {
      const value = inPre ? node.value : node.value.trim().replace(/\s+/g, ' ');
      if (value) fields.push(value);
      return;
    }
    const tag = node.tagName;
    if (['script', 'style', 'template', 'nav', 'aside', 'svg', 'footer'].includes(tag)) return;
    const attrs = Object.fromEntries((node.attrs || []).map(a => [a.name, a.value]));
    if (tag === 'meta' && attrs.name === 'description') fields.push(attrs.content);
    if (tag === 'a' || tag === 'img') fields.push([tag, attrs.href, attrs.src, attrs.alt]);
    if (/^h[1-6]$/.test(tag)) fields.push([tag]);
    for (const child of node.childNodes || []) visit(child, inPre || tag === 'pre');
  }
  visit(parseFragment(page?.html || standaloneHtml));
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}
