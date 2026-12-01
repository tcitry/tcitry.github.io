import { displayDate } from '../components/book/helpers';
import type { ContentPage } from './types';

/** The archive index lists this many of the newest articles and has no further pages. */
export const ARCHIVE_PAGE_SIZE = 200;

/** Single-line note under `/archives/` when older articles remain on the yearly pages. */
export const ARCHIVE_INDEX_LIMIT_NOTE = `仅展示最新 ${ARCHIVE_PAGE_SIZE} 篇`;

const archiveTypes = new Set(['docs', 'posts', 'weekly']);

/** Dated docs, posts, and weeklies — the same set the archive index slices. */
export function datedArchivePages(pages: readonly ContentPage[]): ContentPage[] {
  return pages.filter((page) => page.kind === 'page' && archiveTypes.has(page.type) && page.date);
}

/** Footer copy for `/archives/` when that slice hides older articles. Year pages list everything, so they stay quiet. */
export function archiveIndexLimitNote(pages: readonly ContentPage[]): string | undefined {
  return datedArchivePages(pages).length > ARCHIVE_PAGE_SIZE ? ARCHIVE_INDEX_LIMIT_NOTE : undefined;
}

export function archiveYearPath(year: string): string {
  return `/archives/${year}/`;
}

export function archiveYearFromPath(url: string): string | undefined {
  return /^\/archives\/(\d{4})\/$/.exec(url)?.[1];
}

export function isArchiveIndexPath(url: string): boolean {
  return url === '/archives/';
}

function publicationStamp(page: ContentPage): number {
  const parsed = Date.parse(page.date);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Publication-year groups, newest year and newest article first. */
export function archiveYears(pages: ContentPage[]): { year: string; pages: ContentPage[] }[] {
  const dated = pages
    .filter((page) => page.kind === 'page' && archiveTypes.has(page.type) && /^\d{4}$/.test(displayDate(page).slice(0, 4)))
    .sort((a, b) => publicationStamp(b) - publicationStamp(a) || a.title.localeCompare(b.title, 'zh-CN') || a.url.localeCompare(b.url));
  const result: { year: string; pages: ContentPage[] }[] = [];
  for (const page of dated) {
    const year = displayDate(page).slice(0, 4);
    let group = result.find((item) => item.year === year);
    if (!group) {
      group = { year, pages: [] };
      result.push(group);
    }
    group.pages.push(page);
  }
  return result;
}
