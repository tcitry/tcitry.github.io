import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { asList, collectSources, encodeRoute, matchLegacySources, resolveLegacyRoute } from './legacy-content.mjs';
import { assetPathname } from '../src/lib/public-url.mjs';

// Keep unpublished names in memory. Only a path already in public history can
// become a 404, and only if the source itself explicitly opts out.
export function draftRoutes(records, legacyPages) {
  const legacy = matchLegacySources(records, legacyPages);
  const drafts = new Set();
  const reserved = new Set();
  for (const record of records) {
    const { source, data } = record;
    const article = /^(?:docs|posts|weekly|links)\//.test(source) && !/\/_index\.mdx?$/.test(source);
    const paths = article && data.draft === true ? drafts : reserved;
    const { url } = resolveLegacyRoute(record, legacy.get(source));
    for (const route of [url, ...asList(data.aliases).map(encodeRoute)]) {
      paths.add(assetPathname(route));
    }
  }
  for (const route of reserved) drafts.delete(route);
  return drafts;
}

export async function readDraftRoutes() {
  const blog = path.resolve(process.env.BLOG_DIR || path.join(homedir(), 'Blog'));
  const legacy = JSON.parse(await readFile(new URL('./legacy-routes.json', import.meta.url), 'utf8'));
  return draftRoutes(await collectSources(blog), legacy.pages);
}
