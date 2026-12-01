import assert from 'node:assert/strict';
import { parse } from 'parse5';
import { assetPathname } from '../../src/lib/public-url.mjs';

const attributes = node => Object.fromEntries((node.attrs || []).map(({ name, value }) => [name, value]));
const sidebarBase = 'https://sidebar.invalid';

/** Public pathname spelling: raw `+`, `%2B`, spaces and CJK segments compare as one href. */
function normalizeSidebarHref(href) {
  if (!href) return '';
  try {
    const url = new URL(href, sidebarBase);
    const pathname = assetPathname(url.pathname);
    const tail = `${url.search}${url.hash}`;
    return url.origin === sidebarBase ? `${pathname}${tail}` : `${url.origin}${pathname}${tail}`;
  } catch {
    return href;
  }
}
function normalizeSidebarKey(key) {
  const split = key.indexOf('\n');
  if (split < 0) return normalizeSidebarHref(key);
  return `${normalizeSidebarHref(key.slice(0, split))}\n${key.slice(split + 1)}`;
}
function descendants(node) {
  return [node, ...(node.childNodes || []).flatMap(descendants)];
}
const labelText = node => (node.childNodes || []).map(child => child.nodeName === '#text' ? child.value : child.tagName ? labelText(child) : '').join('').replace(/\s+/g, ' ').trim();

function walkLinks(node, keys) {
  if (node.tagName === 'a') keys.push(`${normalizeSidebarHref(attributes(node).href ?? '')}\n${labelText(node)}`);
  for (const child of node.childNodes || []) walkLinks(child, keys);
}

export const DOCS_SIDEBAR_LINK = '/docs/\nDocs';

function navElements(html, url) {
  const nav = descendants(parse(html)).find(node => node.tagName === 'nav' && attributes(node)['aria-label'] === '主导航');
  if (!nav) throw new Error(`Docs sidebar nav missing: ${url}`);
  const elements = (nav.childNodes || []).filter(node => node.tagName);
  const divider = elements.findIndex(node => node.tagName === 'hr');
  if (divider < 0) throw new Error(`Docs sidebar divider missing: ${url}`);
  return { before: elements.slice(0, divider), after: elements.slice(divider + 1) };
}
function listKeys(elements) {
  const keys = [];
  for (const node of elements) if (node.tagName === 'ul') walkLinks(node, keys);
  return keys;
}

/** Anchors below the site-menu divider, including the Docs link that heads that region. */
export function docsSidebarLinkKeys(html, url = '') {
  const { after } = navElements(html, url);
  const tree = after.find(node => node.tagName === 'ul');
  if (!tree) throw new Error(`Docs sidebar tree missing: ${url}`);
  const keys = [];
  walkLinks(tree, keys);
  return keys;
}

export function assertDocsSidebarScope(html, expectedKeys, url) {
  const { before } = navElements(html, url);
  const docsKey = normalizeSidebarKey(DOCS_SIDEBAR_LINK);
  const menuKeys = listKeys(before).map(normalizeSidebarKey);
  if (menuKeys.includes(docsKey)) assert.fail(`Docs link must be below the divider: ${url}`);
  const actual = docsSidebarLinkKeys(html, url).map(normalizeSidebarKey).sort();
  const want = [docsKey, ...expectedKeys.map(normalizeSidebarKey)].sort();
  if (actual.length === want.length && actual.every((key, index) => key === want[index])) return;
  const actualSet = new Set(actual);
  const wantSet = new Set(want);
  const show = key => key.replace('\n', ' ');
  const missing = want.filter(key => !actualSet.has(key)).slice(0, 3).map(show);
  const extra = actual.filter(key => !wantSet.has(key)).slice(0, 3).map(show);
  assert.fail(`Docs sidebar scope mismatch: ${url} (expected ${want.length}, rendered ${actual.length}; missing ${missing.join(' | ') || 'none'}; extra ${extra.join(' | ') || 'none'})`);
}
