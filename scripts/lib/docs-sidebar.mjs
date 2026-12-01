import assert from 'node:assert/strict';
import { parse } from 'parse5';

const attributes = node => Object.fromEntries((node.attrs || []).map(({ name, value }) => [name, value]));
function descendants(node) {
  return [node, ...(node.childNodes || []).flatMap(descendants)];
}
const labelText = node => (node.childNodes || []).map(child => child.nodeName === '#text' ? child.value : child.tagName ? labelText(child) : '').join('').replace(/\s+/g, ' ').trim();

function walkLinks(node, keys) {
  if (node.tagName === 'a') keys.push(`${attributes(node).href ?? ''}\n${labelText(node)}`);
  for (const child of node.childNodes || []) walkLinks(child, keys);
}

/** Anchors in the docs tree that follows the site-menu divider. Site menu and footer links are excluded. */
export function docsSidebarLinkKeys(html, url = '') {
  const nav = descendants(parse(html)).find(node => node.tagName === 'nav' && attributes(node)['aria-label'] === '主导航');
  if (!nav) throw new Error(`Docs sidebar nav missing: ${url}`);
  const elements = (nav.childNodes || []).filter(node => node.tagName);
  const divider = elements.findIndex(node => node.tagName === 'hr');
  if (divider < 0) throw new Error(`Docs sidebar divider missing: ${url}`);
  const tree = elements.slice(divider + 1).find(node => node.tagName === 'ul');
  if (!tree) throw new Error(`Docs sidebar tree missing: ${url}`);
  const keys = [];
  walkLinks(tree, keys);
  return keys;
}

export function assertDocsSidebarScope(html, expectedKeys, url) {
  const actual = docsSidebarLinkKeys(html, url).sort();
  const want = [...expectedKeys].sort();
  if (actual.length === want.length && actual.every((key, index) => key === want[index])) return;
  const actualSet = new Set(actual);
  const wantSet = new Set(want);
  const show = key => key.replace('\n', ' ');
  const missing = want.filter(key => !actualSet.has(key)).slice(0, 3).map(show);
  const extra = actual.filter(key => !wantSet.has(key)).slice(0, 3).map(show);
  assert.fail(`Docs sidebar must contain only the active branch: ${url} (expected ${want.length}, rendered ${actual.length}; missing ${missing.join(' | ') || 'none'}; extra ${extra.join(' | ') || 'none'})`);
}
