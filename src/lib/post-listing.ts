import { groups } from '../components/book/helpers';
import type { ContentPage, Heading } from './types';

/**
 * Year headings for the `/posts/` index.
 * The slug is the heading id (`<h2 id="2026">`), newest year first,
 * so the right-hand table of contents can scroll to `#2026`.
 */
export function postYearHeadings(entries: ContentPage[]): Heading[] {
  return groups(entries, 'year')
    .filter((group) => /^\d{4}$/.test(group.key))
    .map((group) => ({ depth: 2, slug: group.key, text: group.key }));
}
