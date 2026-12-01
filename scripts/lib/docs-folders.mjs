import path from 'node:path';
import { isPathWithin } from '../../src/lib/docs-navigation.mjs';

const SECTION_INDEX = /(?:^|\/)_index\.mdx?$/i;

export function sectionDirectory(page) {
  const source = String(page?.source || '').replaceAll('\\', '/');
  if (!SECTION_INDEX.test(source)) return '';
  const directory = path.posix.dirname(source);
  return directory === '.' ? '' : directory;
}

/**
 * Nest a docs page under the section for its own directory. An empty parent, the
 * docs root, or a strict ancestor is replaced. A parent outside that directory
 * stays where the content tree already put it.
 */
export function adoptDocsFolderParents(pages) {
  const sections = new Map();
  for (const page of pages) {
    if (page.kind !== 'section' || page.section !== 'docs') continue;
    const directory = sectionDirectory(page);
    if (directory) sections.set(directory, page);
  }
  for (const page of pages) {
    if (page.section !== 'docs' || page.url === '/docs/') continue;
    const source = String(page.source || '').replaceAll('\\', '/');
    if (!source.startsWith('docs/')) continue;
    const ownDirectory = page.kind === 'section' ? sectionDirectory(page) : path.posix.dirname(source);
    const directory = page.kind === 'section' ? path.posix.dirname(ownDirectory) : ownDirectory;
    const parent = sections.get(directory);
    if (!parent || parent === page) continue;
    const current = String(page.parent || '');
    // `/docs/App` must not count as an ancestor of `/docs/Apple/...`.
    const ancestor = current === '/' || isPathWithin(parent.url, current);
    if (!current || ancestor) page.parent = parent.url;
  }
  return pages;
}
