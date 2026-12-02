/**
 * Public JSON-LD. Search stays a Pagefind dialog, so WebSite has no
 * SearchAction. Docs use TechArticle. Docs and posts also emit BreadcrumbList.
 * FAQPage is intentionally absent.
 */

import { publicURL, siteOrigin } from './public-url.mjs';

const author = { '@type': 'Person', name: 'YINDONGLIANG', url: `${siteOrigin}/about/` };

function dated(value) {
  if (typeof value !== 'string' || !value || value.startsWith('0001')) return '';
  const time = Date.parse(value);
  return Number.isFinite(time) && time > 0 ? value : '';
}

function articlePage(page) {
  return page?.kind === 'page' && ['docs', 'posts', 'weekly', 'links'].includes(page.type);
}

function crumbName(url, pages, fallback) {
  const match = pages.find((item) => item?.url === url);
  const title = String(match?.title || fallback || '').replace(/\s+/g, ' ').trim();
  return title || fallback;
}

function decodeSegment(segment) {
  try { return decodeURIComponent(segment); }
  catch { return segment; }
}

/**
 * @param {import('./types').ContentPage} page
 * @param {import('./types').ContentPage[]} pages
 */
export function breadcrumbList(page, pages = []) {
  if (!page?.url || page.kind === 'home' || page.kind === 'taxonomy' || page.kind === 'term') return undefined;
  const docs = page.type === 'docs' || page.section === 'docs' || page.url.startsWith('/docs/');
  const posts = page.type === 'posts' || (page.kind === 'page' && page.url.startsWith('/posts/') && page.url !== '/posts/');
  if (!docs && !posts) return undefined;
  if (posts && !/^\/posts\/.+/.test(page.url)) return undefined;
  const items = [{ name: '首页', item: `${siteOrigin}/` }];
  if (docs) {
    if (page.url !== '/docs/') items.push({ name: '文档', item: publicURL('/docs/') });
    const parts = page.url.split('/').filter(Boolean);
    let path = '/docs/';
    for (let index = 1; index < parts.length; index += 1) {
      path += `${parts[index]}/`;
      if (path === page.url) break;
      items.push({ name: crumbName(path, pages, decodeSegment(parts[index])), item: publicURL(path) });
    }
  } else if (page.url !== '/posts/') {
    items.push({ name: '文章', item: publicURL('/posts/') });
  }
  items.push({ name: crumbName(page.url, [page], page.title || '当前页'), item: publicURL(page.url) });
  if (items.length < 2) return undefined;
  return {
    '@type': 'BreadcrumbList',
    itemListElement: items.map((crumb, index) => ({
      '@type': 'ListItem',
      position: index + 1,
      name: crumb.name,
      item: crumb.item,
    })),
  };
}

function articleNode(page, description, canonical, image) {
  const published = dated(page.date);
  const modified = dated(page.lastmod);
  return {
    '@type': page.type === 'docs' ? 'TechArticle' : 'BlogPosting',
    headline: page.title,
    description,
    url: canonical,
    mainEntityOfPage: canonical,
    author,
    ...(published ? { datePublished: published } : {}),
    ...(modified ? { dateModified: modified } : {}),
    ...(image ? { image } : {}),
  };
}

/**
 * @param {import('./types').ContentPage} page
 * @param {{ description?: string, canonical?: string, image?: string, notFound?: boolean, pages?: import('./types').ContentPage[] }} options
 */
export function structuredDataFor(page, options = {}) {
  if (!page || options.notFound || !options.canonical) return undefined;
  const graph = [];
  if (page.url === '/') {
    graph.push({
      '@type': 'WebSite',
      name: "LYon's Blog",
      url: `${siteOrigin}/`,
      description: options.description || '',
      inLanguage: 'zh-CN',
      publisher: author,
    });
  }
  if (articlePage(page)) graph.push(articleNode(page, options.description || '', options.canonical, options.image));
  const crumbs = breadcrumbList(page, options.pages || []);
  if (crumbs && (articlePage(page) || page.kind === 'section' && (page.section === 'docs' || page.url.startsWith('/docs/')))) graph.push(crumbs);
  if (!graph.length) return undefined;
  return { '@context': 'https://schema.org', '@graph': graph };
}
