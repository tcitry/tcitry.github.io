import { z } from 'zod';
import { searchRetrievalOptions } from '../src/lib/ai-search-retrieval-options.mjs';
import { markdownPathnames } from '../src/lib/markdown-routes.mjs';
import { siteOrigin } from '../src/lib/public-url.mjs';
import {
  mapAISearchResponse,
  publicSearchReferences,
  publicSearchURL,
} from '../src/lib/search-ai-client.ts';

const documentFields = {
  id: z.string().describe('The article ID returned by search.'),
  title: z.string(),
  url: z.string(),
};
const readOnly = { readOnlyHint: true, openWorldHint: false };
const maxBodyBytes = 2 * 1024 * 1024;

async function readText(response) {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error('Blog content is unavailable.');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '';
  let bytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > maxBodyBytes) {
        await reader.cancel();
        throw new Error('Blog response exceeds the size limit.');
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

async function references(requestOptions) {
  const response = await fetch(siteOrigin + '/search/references.json', requestOptions);
  return publicSearchReferences(JSON.parse(await readText(response)), siteOrigin);
}

function asDocument({ url, title }) {
  const canonical = new URL(url, siteOrigin);
  return { id: canonical.pathname, title, url: canonical.href };
}

function toolError(text) {
  return { isError: true, content: [{ type: 'text', text }] };
}

function articleTool(context, run, failure) {
  return async (input, { signal }) => {
    try {
      const limiter = context.env.MCP_ARTICLE_LIMIT;
      if (limiter) {
        const key = context.req.header('CF-Connecting-IP') ?? 'local';
        if (!(await limiter.limit({ key })).success) {
          return toolError('Blog MCP request limit reached. Try again in a minute.');
        }
      }
      const requestOptions = {
        credentials: 'omit',
        redirect: 'manual',
        signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
      };
      const data = await run(input, requestOptions);
      return { structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }] };
    } catch {
      return toolError(failure);
    }
  };
}

export function registerArticleTools(server, context) {
  server.registerTool('search', {
    description: 'Search published tcitry-blog articles. Pass a returned article ID to fetch for the full Markdown.',
    inputSchema: { query: z.string().max(512).trim().min(1) },
    outputSchema: { results: z.array(z.object(documentFields)) },
    annotations: readOnly,
  }, articleTool(context, async ({ query }, requestOptions) => {
    const [refs, response] = await Promise.all([
      references(requestOptions),
      fetch(publicSearchURL(context.env.AI_SEARCH_PUBLIC_URL), {
        ...requestOptions,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, ai_search_options: searchRetrievalOptions() }),
      }).then(readText),
    ]);
    const { results, updating } = mapAISearchResponse(JSON.parse(response), refs, siteOrigin);
    const documents = results.map(asDocument);
    if (updating && documents.length === 0) {
      // Search chunks can lag the published manifest. Only use current titles in that case.
      const titleQuery = query.normalize('NFKC').toLowerCase();
      return {
        results: refs.filter(ref => ref.title.normalize('NFKC').toLowerCase().includes(titleQuery))
          .slice(0, 10)
          .map(asDocument),
      };
    }
    return { results: documents };
  }, 'Blog search is temporarily unavailable.'));

  server.registerTool('fetch', {
    description: 'Retrieve the full published Markdown for an article ID returned by search.',
    inputSchema: { id: z.string().min(1).max(2048) },
    outputSchema: { ...documentFields, text: z.string() },
    annotations: readOnly,
  }, articleTool(context, async ({ id }, requestOptions) => {
    const refs = await references(requestOptions);
    const reference = refs.find(ref => new URL(ref.url).pathname === id);
    if (!reference) throw new Error('Unknown article ID.');

    const [markdownPath] = markdownPathnames(id);
    const response = await fetch(siteOrigin + markdownPath, requestOptions);
    const contentType = response.headers.get('Content-Type');
    const link = response.headers.get('Link');
    if (!/^text\/markdown(?:;|$)/i.test(contentType ?? '')
        || !link?.includes(`<${reference.url}>; rel="canonical"`)) {
      await response.body?.cancel();
      throw new Error('Markdown mirror does not match the article.');
    }
    return { ...asDocument(reference), text: await readText(response) };
  }, 'Published Markdown is unavailable for this article ID.'));
}
