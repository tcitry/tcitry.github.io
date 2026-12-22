import {
  clerkInstrumentHandler,
  clerkInstrumentServer,
  generateProtectedResourceMetadata,
  metadataCorsHeaders,
} from '@clerk/mcp-tools/hono';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { registerArticleTools } from './articles.mjs';
import { verifyClerkOAuth } from './clerk-oauth.mjs';
import { protectedResourceMetadataUrl } from './discovery.mjs';

function createServer(context) {
  const server = new McpServer({ name: 'tcitry-blog', version: '0.2.0' });
  // Reporting must not add Clerk's submit_feedback tool to the article API.
  clerkInstrumentServer(server, { tools: false });
  registerArticleTools(server, context);
  return server;
}

function metadata(env) {
  return generateProtectedResourceMetadata({
    resourceUrl: env.MCP_RESOURCE_URL,
    ...(env.CLERK_OAUTH_ISSUER
      ? { authServerUrl: env.CLERK_OAUTH_ISSUER }
      : { publishableKey: env.CLERK_PUBLISHABLE_KEY }),
    properties: { scopes_supported: ['profile'] },
  });
}

const app = new Hono();

app.on(['GET', 'OPTIONS'], '/.well-known/oauth-protected-resource/*', (context) => {
  if (context.req.url !== protectedResourceMetadataUrl(context.env.MCP_RESOURCE_URL).href) {
    return context.notFound();
  }
  if (context.req.method === 'OPTIONS') return context.body(null, 200, metadataCorsHeaders);
  return context.json(metadata(context.env), 200, metadataCorsHeaders);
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

app.all('/mcp', requestLimit, bodyLimit({ maxSize: 16 * 1024 }), (context) => {
  const { resource, authorization_servers: [issuer], scopes_supported } = metadata(context.env);
  if (context.req.url !== resource) return context.text('Misdirected request.', 421);
  const origin = context.req.header('Origin');
  if (origin && origin !== new URL(resource).origin) {
    return context.text('Origin is not allowed.', 403);
  }
  context.header('Access-Control-Expose-Headers', 'WWW-Authenticate');

  // SDK 1.x transports are single-use in stateless mode, even for identical request IDs.
  const handler = async (request, { authInfo }) => {
    const server = createServer(context);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    try {
      return await transport.handleRequest(request, { authInfo });
    } finally {
      await server.close();
    }
  };

  return clerkInstrumentHandler(handler, {
    resourceUrl: resource,
    requiredScopes: scopes_supported,
    verifyToken: (token) => verifyClerkOAuth(token, issuer, resource, context.env),
    // The Hono adapter schedules reports with the Worker's executionCtx.waitUntil.
    reporting: { secretKey: context.env.CLERK_SECRET_KEY },
  })(context);
});

export default app;
