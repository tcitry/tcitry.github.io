import { lowercaseRoute } from './route-redirects.mjs';
import { docsSectionOverviewRedirects } from '../src/lib/docs-section-shells.mjs';
import { assetPathname } from '../src/lib/public-url.mjs';

/**
 * Empty docs `_index` URLs stop being canonical pages. Their aliases are static
 * 301s so route history still covers the old URL. Lowercase and `/docs/Xcode/`
 * twins stay worker-only, matching the automatic rules those canonical URLs
 * used to receive, and they point at the overview so the redirect does not hop
 * through the retired section URL.
 *
 * Sources and targets use `assetPathname`. `routeLifecycle` stores canonical
 * routes in that spelling, so a raw `+`, `:`, `@` or space would not resolve.
 */
export function docsSectionRedirectPlan(pages) {
  const aliases = docsSectionOverviewRedirects(pages).map(([from, to]) => [assetPathname(from), assetPathname(to)]);
  const workerExtras = [];
  for (const [from, to] of aliases) {
    const target = assetPathname(to);
    const lower = lowercaseRoute(from);
    if (lower !== from) workerExtras.push([lower, target]);
    if (from.startsWith('/docs/Apple/')) workerExtras.push([assetPathname(from.replace('/docs/Apple/', '/docs/Xcode/')), target]);
  }
  return { aliases, workerExtras };
}
