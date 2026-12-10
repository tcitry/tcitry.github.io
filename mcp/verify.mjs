import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { markdownPathnames } from '../src/lib/markdown-routes.mjs';

const endpoint = new URL(process.argv[2] ?? 'http://localhost:8795/mcp');
const anonymousClient = new Client({ name: 'tcitry-blog-mcp-smoke', version: '1.0.0' });
const client = new Client({ name: 'tcitry-blog-mcp-smoke', version: '1.0.0' });

try {
  await anonymousClient.connect(new StreamableHTTPClientTransport(endpoint));
  const { tools } = await anonymousClient.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['fetch', 'search']);

  const anonymous = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'search', arguments: { query: 'Durable Objects' } },
    }),
    signal: AbortSignal.timeout(15_000),
  });
  assert.equal(anonymous.status, 401);
  const challenge = anonymous.headers.get('WWW-Authenticate');
  const metadataURL = challenge?.match(/resource_metadata="([^"]+)"/)?.[1];
  assert.equal(metadataURL, new URL('/.well-known/oauth-protected-resource/mcp', endpoint).href);
  const metadata = await (await fetch(metadataURL, { signal: AbortSignal.timeout(15_000) })).json();
  assert.equal(metadata.resource, endpoint.href);
  assert.equal(metadata.authorization_servers.length, 1);
  const token = process.env.MCP_ACCESS_TOKEN;
  assert.ok(token, 'Set MCP_ACCESS_TOKEN to a Clerk OAuth access token for this resource.');
  await client.connect(new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  }));
  const search = await client.callTool({
    name: 'search',
    arguments: { query: 'Durable Objects' },
  });
  assert.ok(!search.isError, search.content[0]?.text);
  const match = search.structuredContent.results.find(article => /Durable Objects/i.test(article.title));
  assert.ok(match, 'Search should return an article about Durable Objects.');

  const result = await client.callTool({ name: 'fetch', arguments: { id: match.id } });
  assert.ok(!result.isError, result.content[0]?.text);
  const article = result.structuredContent;
  assert.deepEqual({ id: article.id, title: article.title, url: article.url }, match);
  assert.deepEqual(JSON.parse(result.content[0].text), article);

  const [markdownPath] = markdownPathnames(match.id);
  const mirror = await fetch(new URL(markdownPath, match.url), { redirect: 'error', signal: AbortSignal.timeout(15_000) });
  assert.equal(mirror.status, 200);
  assert.equal(article.text, await mirror.text());
  assert.ok(article.text.trim());

  const unknown = await client.callTool({
    name: 'fetch',
    arguments: { id: 'https://example.com/private.md' },
  });
  assert.equal(unknown.isError, true);
  console.log(JSON.stringify({
    endpoint: endpoint.href,
    title: match.title,
    url: match.url,
    markdownBytes: Buffer.byteLength(article.text),
    mirrorMatches: true,
    unknownIDRejected: true,
  }, null, 2));
} finally {
  await Promise.all([anonymousClient.close(), client.close()]);
}
