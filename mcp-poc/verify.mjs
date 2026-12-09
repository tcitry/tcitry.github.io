import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { markdownPathnames } from '../src/lib/markdown-routes.mjs';

const endpoint = new URL(process.argv[2] ?? 'http://localhost:8795/mcp');
const client = new Client({ name: 'tcitry-blog-mcp-smoke', version: '1.0.0' });

try {
  await client.connect(new StreamableHTTPClientTransport(endpoint));
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['fetch', 'search']);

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
  await client.close();
}
