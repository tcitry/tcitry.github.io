import {
  generateProtectedResourceMetadata,
  isClerkAuthInfo,
  metadataCorsHeaders,
  mcpAuth,
  protectedResourceMetadataHandler,
  streamableHttpHandler,
} from '@clerk/mcp-tools/hono';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { registerArticleTools } from './articles.mjs';
import { verifyClerkOAuth } from './clerk-oauth.mjs';
import { bookmarkBridgeConfigured, bookmarkScope, bookmarkToolName, registerBookmarkTool } from './bookmarks.mjs';

class JsonResponseTransport extends WebStandardStreamableHTTPServerTransport {
  constructor(options) {
    // Await the tool result before returning the Worker response.
    super({ ...options, enableJsonResponse: true });
  }
}

function createServer(context, enableWhoami) {
  const server = new McpServer({ name: 'tcitry-blog', version: '0.2.0' });
  registerArticleTools(server, context);
  registerBookmarkTool(server, context.env);
  if (!enableWhoami) return server;

  server.registerTool('whoami', {
    description: 'Return the Clerk user ID that authorized this connection.',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, async (_args, { authInfo }) => {
    if (!isClerkAuthInfo(authInfo)) {
      return { isError: true, content: [{ type: 'text', text: 'Clerk OAuth authorization is required.' }] };
    }
    return { content: [{ type: 'text', text: authInfo.extra.userId }] };
  });
  return server;
}

function authOptions(context) {
  const { CLERK_OAUTH_ISSUER: issuer, MCP_RESOURCE_URL: resourceUrl } = context.env;
  return {
    resourceUrl,
    requiredScopes: ['profile'],
    discoverable: false,
    ...(issuer ? { verifyToken: (token) => verifyClerkOAuth(token, issuer, resourceUrl) } : {}),
  };
}

const app = new Hono();

const metadataPath = '/.well-known/oauth-protected-resource/mcp';
app.options(metadataPath, (context) => context.body(null, 200, metadataCorsHeaders));
app.get(metadataPath, (context) => {
  const options = authOptions(context);
  const issuer = context.env.CLERK_OAUTH_ISSUER;
  if (!issuer) return protectedResourceMetadataHandler(options)(context);
  return context.json(generateProtectedResourceMetadata({
    authServerUrl: issuer,
    resourceUrl: options.resourceUrl,
    properties: {
      scopes_supported: bookmarkBridgeConfigured(context.env)
        ? [...options.requiredScopes, bookmarkScope] : options.requiredScopes,
    },
  }), 200, metadataCorsHeaders);
});

async function requestLimit(context, next) {
  const limiter = context.env.MCP_REQUEST_LIMIT;
  const key = context.req.header('CF-Connecting-IP') ?? 'local';
  if (limiter && !(await limiter.limit({ key })).success) {
    context.header('Cache-Control', 'no-store');
    context.header('Retry-After', '60');
    return context.text('Blog MCP request limit reached.', 429);
  }
  await next();
  context.header('Cache-Control', 'no-store');
}

async function requireBookmarkScope(context, next) {
  if (!context.env.CLERK_OAUTH_ISSUER || !bookmarkBridgeConfigured(context.env)
      || context.req.method !== 'POST' || context.get('mcpAuth')?.scopes.includes(bookmarkScope)) {
    return next();
  }

  const payload = await context.req.raw.clone().json().catch(() => null);
  const messages = Array.isArray(payload) ? payload : [payload];
  if (!messages.some(message => message?.method === 'tools/call' && message.params?.name === bookmarkToolName)) {
    return next();
  }

  const metadataUrl = new URL(metadataPath, context.env.MCP_RESOURCE_URL);
  const challenge = `Bearer error="insufficient_scope", scope="profile ${bookmarkScope}", resource_metadata="${metadataUrl}"`;
  return context.json({ error: 'insufficient_scope' }, 403, { 'WWW-Authenticate': challenge });
}

app.all('/mcp', requestLimit, bodyLimit({ maxSize: 16 * 1024 }), (context, next) => {
  const origin = context.req.header('Origin');
  if (origin && origin !== new URL(context.env.MCP_RESOURCE_URL).origin) {
    return context.text('Origin is not allowed.', 403);
  }
  return mcpAuth(authOptions(context))(context, next);
}, requireBookmarkScope, (context) => {
  const enableWhoami = context.env.MCP_ENABLE_WHOAMI === 'true';
  return streamableHttpHandler(
    () => createServer(context, enableWhoami),
    JsonResponseTransport,
  )(context);
});

export default app;
