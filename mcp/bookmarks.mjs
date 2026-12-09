import { isClerkAuthInfo } from '@clerk/mcp-tools/hono';
import { SignJWT } from 'jose';
import { z } from 'zod';

export const bookmarkScope = 'bookmarks:read';
export const bookmarkToolName = 'list_my_bookmarks';

function convexSiteUrl(env) {
  return env.MCP_CONVEX_SITE_URL ?? env.MCP_BOOKMARKS_CONVEX_SITE_URL;
}

export function bookmarkBridgeConfigured(env) {
  return Boolean(convexSiteUrl(env)
    && (env.CLERK_OAUTH_ISSUER || env.MCP_BOOKMARKS_CLIENT_ID)
    && /^[a-f0-9]{64}$/.test(env.MCP_BOOKMARKS_BRIDGE_SECRET ?? ''));
}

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
  if (!bookmarkBridgeConfigured(env)) return;

  const endpoint = new URL('/mcp/bookmarks', convexSiteUrl(env));
  if (endpoint.protocol !== 'https:' || !endpoint.hostname.endsWith('.convex.site')) {
    throw new Error('The bookmark bridge requires a Convex HTTPS deployment.');
  }
  const key = new TextEncoder().encode(env.MCP_BOOKMARKS_BRIDGE_SECRET);

  server.registerTool(bookmarkToolName, {
    description: 'List the Blog bookmarks saved by the account that granted OAuth access, newest first.',
    inputSchema: z.strictObject({
      limit: z.number().int().min(1).max(50).optional(),
      cursor: z.string().min(1).max(2048).optional().describe('The nextCursor returned by a previous call.'),
    }),
    outputSchema: bookmarkPage,
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ limit = 20, cursor = null }, { authInfo, signal }) => {
    const userId = authInfo?.extra?.userId;
    const authorized = env.CLERK_OAUTH_ISSUER
      ? authInfo?.scopes.includes(bookmarkScope)
      : isClerkAuthInfo(authInfo) && authInfo.clientId === env.MCP_BOOKMARKS_CLIENT_ID;
    if (!authorized || typeof userId !== 'string' || !/^user_[a-zA-Z0-9]{1,128}$/.test(userId)) {
      return toolError('Authorize Blog bookmark read access before calling this tool.');
    }

    try {
      if (env.MCP_BOOKMARK_LIMIT && !(await env.MCP_BOOKMARK_LIMIT.limit({ key: userId })).success) {
        return toolError('Bookmark request limit reached. Try again in a minute.');
      }
      // Sign a separate, short-lived assertion for this Convex endpoint.
      const assertion = await new SignJWT({ limit, cursor })
        .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
        .setIssuer('tcitry-blog-mcp')
        .setAudience(endpoint.href)
        .setSubject(userId)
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
