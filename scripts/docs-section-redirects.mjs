import { lowercaseRoute } from './route-redirects.mjs';
import { docsSectionOverviewRedirects } from '../src/lib/docs-section-shells.mjs';

/**
 * Empty docs `_index` URLs stop being canonical pages. Their aliases are static
 * 301s so route history still covers the old URL. Lowercase and `/docs/Xcode/`
 * twins stay worker-only, matching the automatic rules those canonical URLs
 * used to receive, and they point at the overview so the redirect does not hop
 * through the retired section URL.
 */
export function docsSectionRedirectPlan(pages) {
  const aliases = docsSectionOverviewRedirects(pages);
  const workerExtras = [];
  for (const [from, to] of aliases) {
    const lower = lowercaseRoute(from);
    if (lower !== from) workerExtras.push([lower, to]);
    if (from.startsWith('/docs/Apple/')) workerExtras.push([from.replace('/docs/Apple/', '/docs/Xcode/'), to]);
  }
  return { aliases, workerExtras };
}
