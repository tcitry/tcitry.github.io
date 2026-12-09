import { isClerkAuthInfo } from '@clerk/mcp-tools/hono';
import { SignJWT } from 'jose';
import { z } from 'zod';

const bookmarkPage = z.object({
  bookmarks: z.array(z.object({
    pathname: z.string(),
    title: z.string(),
    updatedAt: z.number(),
  })),
  nextCursor: z.string().nullable(),
});

function toolError(text) {
  return { isError: true, content: [{ type: 'text', text }] };
}

export function registerBookmarkTool(server, env) {
  const site = env.MCP_BOOKMARKS_CONVEX_SITE_URL;
  const secret = env.MCP_BOOKMARKS_BRIDGE_SECRET;
  const clientId = env.MCP_BOOKMARKS_CLIENT_ID;
  if (!site || !clientId || !/^[a-f0-9]{64}$/.test(secret ?? '')) return;

  const endpoint = new URL('/mcp/bookmarks', site);
  if (endpoint.protocol !== 'https:' || !endpoint.hostname.endsWith('.convex.site')) {
    throw new Error('The bookmark bridge requires a Convex HTTPS deployment.');
  }
  const key = new TextEncoder().encode(secret);

  server.registerTool('list_my_bookmarks', {
    description: 'List the Blog bookmarks saved by the account that granted OAuth access, newest first.',
    inputSchema: z.strictObject({
      limit: z.number().int().min(1).max(50).optional(),
      cursor: z.string().min(1).max(2048).optional().describe('The nextCursor returned by a previous call.'),
    }),
    outputSchema: bookmarkPage,
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ limit = 20, cursor = null }, { authInfo, signal }) => {
    if (!isClerkAuthInfo(authInfo) || authInfo.clientId !== clientId) {
      return toolError('Authorize through the Blog bookmarks OAuth client to read your bookmarks.');
    }

    try {
      // Sign a separate, short-lived assertion for this Convex endpoint.
      const assertion = await new SignJWT({ limit, cursor })
        .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
        .setIssuer('tcitry-blog-mcp')
        .setAudience(endpoint.href)
        .setSubject(authInfo.extra.userId)
        .setIssuedAt()
        .setExpirationTime('30s')
        .sign(key);
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { Authorization: `Bearer ${assertion}` },
        redirect: 'manual',
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 400) return toolError('Invalid bookmark page cursor.');
        throw new Error('Bookmark lookup failed.');
      }
      const data = bookmarkPage.parse(await response.json());
      return { structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }] };
    } catch {
      return toolError('Blog bookmarks are temporarily unavailable.');
    }
  });
}
