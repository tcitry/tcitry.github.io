import {fileURLToPath} from 'node:url';

// Resolve only the site's existing service seams. Keep the original client
// graph available to the current writer until the coordinated cutover.
const components = fileURLToPath(new URL('../../src/components/', import.meta.url)).replaceAll('\\', '/');
const adapters = new Map([
  ['./service-errors', 'auth/worker-service-errors.ts'],
  ['../social/social-hooks', 'social/worker-social-hooks.tsx'],
  ['../membership/useMembership', 'social/worker-social-hooks.tsx'],
  ['../social/social-session', 'auth/WorkerServices.tsx'],
  ['../social/social-errors', 'social/worker-social-errors.ts'],
  ['./attachment-hooks', 'comments/worker-attachment-hooks.tsx'],
  ['../comments/attachment-hooks', 'comments/worker-attachment-hooks.tsx'],
  ['./reader-hooks', 'reader/worker-reader-hooks.tsx'],
  ['./reader-hooks-panels', 'reader/worker-reader-panels.tsx'],
  ['../reader/ReaderAnnotations', 'reader/WorkerAnnotations.tsx'],
  ['./email-hooks', 'email/worker-email-hooks.tsx'],
  ['../email/email-hooks', 'email/worker-email-hooks.tsx'],
  ['./chat-hooks', 'chat/worker-chat-hooks.ts'],
]);

function rejectLegacy(id) {
  if (/(?:^|\/)(?:convex|@convex-dev)(?:\/|$)/.test(id.replaceAll('\\', '/').split('?')[0])) {
    throw Error('The Cloudflare client cannot load the legacy backend');
  }
}

export function cloudflareClient() {
  return {
    name: 'blog-cloudflare-client',
    enforce: 'pre',
    resolveId(id, importer) {
      rejectLegacy(id);
      if (importer?.replaceAll('\\', '/').startsWith(components) && adapters.has(id)) {
        return components + adapters.get(id);
      }
    },
    // Check resolved paths too, including imports through an alias or a barrel.
    load(id) { rejectLegacy(id); },
  };
}
