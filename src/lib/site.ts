import generated from '../../.generated/content.json';
import { ARCHIVE_PAGE_SIZE, archiveYears, datedArchivePages } from './archive-listing';
import { buildDocsNavigation, byDate, byMenu, compareLegacyTitles, docsNavigationSection, scopeDocsNavigation } from './docs-navigation.mjs';
import { docsSectionOverviewTarget } from './docs-section-shells.mjs';
import { postYearHeadings } from './post-listing';
import type { ContentPage, PageView, SiteContent, TaxonomyTerm } from './types';
export { compareLegacyTitles, byDate };

export const content = generated as SiteContent;
export function createPage(overrides: Partial<ContentPage> = {}): ContentPage {
  return {
    id: '', source: '', url: '/', title: "LYon's Blog", kind: 'page',
    section: '', type: '', layout: '', date: '', lastmod: '', description: '',
    summary: '', html: '', headings: [], tags: [], categories: [], aliases: [],
    weight: 0, hidden: false, collapse: true, toc: true, image: '', link: '',
    redirect: false, parent: '', wordCount: 0, params: {}, ...overrides,
  };
}

const dateValue = (value: string) => Date.parse(value) || 0;
export const regularPages = content.pages.filter(p => p.kind === 'page');
export const navigation = buildDocsNavigation(content.pages);
export function docsTreeForPage(page: Pick<ContentPage, 'id' | 'url' | 'kind' | 'source' | 'params'>) {
  return scopeDocsNavigation(navigation, page);
}

function entriesFor(page: ContentPage): ContentPage[] {
  if (page.kind === 'home') return datedArchivePages(content.pages).sort(byDate);
  if (page.url === '/archives/') return datedArchivePages(content.pages).sort(byDate);
  if (page.type === 'timeline') return regularPages.filter(p => p.type === 'timeline' && dateValue(p.date) >= Date.parse('2000-01-01')).sort(byDate);
  if (page.kind === 'section') {
    if (page.url === '/posts/') return regularPages.filter(p => ['posts', 'weekly'].includes(p.type) && p.date).sort(byDate);
    if (page.url === '/weekly/') return regularPages.filter(p => p.type === 'weekly' && p.date).sort(byDate);
    if (page.url === '/links/') return regularPages.filter(p => p.type === 'links').sort(byDate);
    if (page.section === 'docs') {
      const sectionRoot = docsNavigationSection(page);
      return content.pages.filter((child) => {
        if (child.hidden || (child.parent !== page.id && child.parent !== page.url && child.parent !== page.source)) return false;
        const childSection = docsNavigationSection(child);
        // Use the same section membership as the sidebar.
        return !sectionRoot || !childSection || childSection === sectionRoot;
      }).sort(byMenu);
    }
    return regularPages.filter(p => p.section === page.section && p.url.startsWith(page.url)).sort(byDate);
  }
  return [];
}

export function buildViews(): PageView[] {
  const views: PageView[] = [];
  const urls = new Set<string>();
  const push = (view: PageView) => {
    if (urls.has(view.page.url)) return;
    urls.add(view.page.url);
    views.push(view);
  };
  for (const page of content.pages) {
    if (page.kind === 'taxonomy' || page.kind === 'term') continue;
    // An empty docs `_index` with a sibling overview 301s there and is not a page.
    if (docsSectionOverviewTarget(page, content.pages)) continue;
    const entries = entriesFor(page);
    const archiveIndex = page.url === '/archives/';
    // `/posts/` stays one page. Its years are in-page headings, not extra routes.
    const pageSize = page.url === '/posts/' ? 0 : page.kind === 'home' ? 10 : page.kind === 'section' && page.type === 'weekly' ? 40 : 0;
    const total = pageSize ? Math.max(1, Math.ceil(entries.length / pageSize)) : 1;
    const paginationUrls = Array.from({ length: total }, (_, index) => index === 0 ? page.url : `${page.url}page/${index + 1}/`);
    for (let index = 0; index < total; index++) {
      const viewPage = index === 0 ? page : { ...page, id: `${page.id}:page:${index + 1}`, url: paginationUrls[index], aliases: [] };
      push({
        page: page.url === '/posts/' && index === 0 ? { ...page, toc: true, headings: postYearHeadings(entries) } : viewPage,
        entries: archiveIndex ? entries.slice(0, ARCHIVE_PAGE_SIZE) : pageSize ? entries.slice(index * pageSize, (index + 1) * pageSize) : entries,
        ...(pageSize > 0 ? { pagination: { current: index + 1, total, urls: paginationUrls } } : {}),
      });
    }
  }
  for (const group of archiveYears(content.pages)) {
    push({
      page: createPage({
        id: `@site:archive-year:${group.year}`,
        url: `/archives/${group.year}/`,
        title: group.year,
        description: `${group.year} 年发布的文档、文章和周刊。`,
        kind: 'page',
        type: 'archives-year',
        section: 'archives',
        layout: 'list',
        toc: true,
        params: { siteOwned: true },
      }),
      entries: group.pages,
    });
  }
  for (const taxonomy of ['tags', 'categories'] as const) {
    const sourceIndex = content.pages.find(page => page.url === `/${taxonomy}/`);
    push({ page: createPage({
      ...sourceIndex, id: taxonomy, url: `/${taxonomy}/`, title: taxonomy === 'tags' ? 'Tags' : 'Categories',
      kind: 'taxonomy', section: taxonomy, type: taxonomy,
      toc: taxonomy === 'categories' ? false : sourceIndex?.toc ?? true,
    }), entries: [] });
    for (const term of content[taxonomy]) {
      const ids = new Set(term.pageIds);
      const entries = content.pages.filter(page => ids.has(page.id)).sort(byDate);
      push({ page: createPage({ id: `${taxonomy}:${term.name}`, url: term.url, title: term.name, kind: 'term', section: taxonomy, type: taxonomy }), entries, term });
    }
  }
  return views;
}

export function pagesForTerm(term: TaxonomyTerm) {
  const ids = new Set(term.pageIds);
  return content.pages.filter(page => ids.has(page.id)).sort(byDate);
}
