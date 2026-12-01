import { groups } from '../components/book/helpers';
import type { ContentPage, Heading } from './types';

export interface PostYearTocItem {
  href: string;
  label: string;
  count: number;
}

/**
 * Year rows for the `/posts/` index, newest year first.
 * `href` is the in-page anchor (`#2026`) for `<h2 id="2026">`.
 * `count` is the number of posts and weeklies listed under that year.
 */
export function postYearTocItems(entries: ContentPage[]): PostYearTocItem[] {
  return groups(entries, 'year')
    .filter((group) => /^\d{4}$/.test(group.key))
    .map((group) => ({
      href: `#${group.key}`,
      label: group.key,
      count: group.pages.length,
    }));
}

/** Heading ids match {@link postYearTocItems}, so the table of contents scrolls to the same years. */
export function postYearHeadings(entries: ContentPage[]): Heading[] {
  return postYearTocItems(entries).map((item) => ({ depth: 2, slug: item.label, text: item.label }));
}
