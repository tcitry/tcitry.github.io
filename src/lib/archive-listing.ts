import { displayDate } from '../components/book/helpers';
import type { ContentPage } from './types';

/** Archive index and each year page render at most this many articles. */
export const ARCHIVE_PAGE_SIZE = 200;

const archiveTypes = new Set(['docs', 'posts', 'weekly']);

export function archiveYearPath(year: string): string {
  return `/archives/${year}/`;
}

export function archiveYearFromPath(url: string): string | undefined {
  return /^\/archives\/(\d{4})\/(?:page\/\d+\/)?$/.exec(url)?.[1];
}

export function isArchiveIndexPath(url: string): boolean {
  return url === '/archives/' || /^\/archives\/page\/\d+\/$/.test(url);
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
