import { DurableObject } from 'cloudflare:workers';
import { AccessError, authenticate, membership } from './lib/identity';
import { bookmarkRequest } from './lib/bookmarks';
import { readerRequest } from './lib/reader';
import { readerPath } from './lib/reader-path';
import { admitReaderWrite, flushBookmarks, pilotEnabled, subscribe } from './lib/bookmark-room';
export { RealtimeRoom } from './lib/bookmark-room';

// Unrouted. Only the isolated development harness opts in to reader writes.
function reply(status: number, code: string, head = false, data?: object) {
  return new Response(head ? null : JSON.stringify(data ?? { code }), { status, headers: {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'private, no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  } });
}

export class ChatSession extends DurableObject<Env> {
  async fetch() { return reply(404, 'NOT_FOUND'); }
}

async function jsonInput(request: Request, maxBytes = 8192) {
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers.get('content-type') ?? '')
      || !request.body || Number(request.headers.get('content-length')) > maxBytes) throw Error('INVALID_INPUT');
  const body = request.body.getReader();
  const data = new Uint8Array(maxBytes);
  let length = 0;
  for (;;) {
    const { done, value } = await body.read();
    if (done) break;
    if (length + value.length > data.length) {
      await body.cancel();
      throw Error('INVALID_INPUT');
    }
    data.set(value, length);
    length += value.length;
  }
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data.subarray(0, length))) as unknown; }
  catch { throw Error('INVALID_INPUT'); }
}

export default {
  async fetch(request, env, ctx) {
    const head = request.method === 'HEAD';
    const start = Date.now();
    const respond = (status: number, code: string, data?: object) => {
      // Never derive a request ID from an external header or log a URL.
      const requestId = crypto.randomUUID();
      const response = reply(status, code, head, data);
      response.headers.set('x-request-id', requestId);
      console.info({ requestId, status, code, elapsedMs: Date.now() - start });
      return response;
    };
    const url = new URL(request.url);
    const health = url.pathname === '/api/v1/health';
    const member = url.pathname === '/api/v1/me/membership';
    const role = url.pathname === '/api/v1/me/consultation-role';
    const reader = /^\/api\/v1\/reader\/(getReadingMark|setReadingMark|clearReadingMark|listReadingMarks|listPageTextAnnotations|listTextAnnotations|createTextAnnotation|deleteTextAnnotation|events)$/.exec(url.pathname)?.[1];
    const action = reader ?? /^\/api\/v1\/bookmarks\/(get|set|list|events)$/.exec(url.pathname)?.[1];
    if (action && pilotEnabled(env)) {
      const article = reader === 'events' && request.method === 'POST';
      if (url.search || request.headers.has('upgrade') || request.method !== (action === 'events' && !article ? 'GET' : 'POST')) {
        return respond(404, 'NOT_FOUND');
      }
      try {
        const stage = await env.DB.prepare('SELECT stage FROM backend_environment WHERE id=1').first('stage');
        if (stage !== 'dev') return respond(503, 'UNAVAILABLE');
        const user = await authenticate(request, env);
        if (action === 'events') {
          let scope = reader ? 'reader' : 'bookmarks';
          if (article) {
            const body = await jsonInput(request);
            if (!body || typeof body !== 'object' || !('pathname' in body) || Object.keys(body).length !== 1) {
              return respond(400, 'INVALID_INPUT');
            }
            const bytes = new TextEncoder().encode(readerPath(body.pathname));
            const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
            scope = 'article:' + Array.from(hash, b => b.toString(16).padStart(2, '0')).join('');
          }
          return await subscribe(env, user.owner, user.expiresAt, scope);
        }
        // Escaped JSON can use six bytes for each UTF-16 unit of a valid note.
        const input = await jsonInput(request, reader === 'createTextAnnotation' ? 49152 : 8192);
        if (user.expiresAt <= Date.now()) return respond(401, 'UNAUTHENTICATED');
        if (['set', 'setReadingMark', 'clearReadingMark', 'createTextAnnotation', 'deleteTextAnnotation'].includes(action)) {
          await admitReaderWrite(env, user.owner);
        }
        const result = action === 'get' || action === 'set' || action === 'list'
          ? await bookmarkRequest(env.DB, user, action, input)
          : await readerRequest(env.DB, user, action, input);
        if (result.changed) ctx.waitUntil(flushBookmarks(env, user.owner).catch(() => {
          console.warn({ code: 'INVALIDATION_DEFERRED' });
        }));
        return respond(200, 'OK', result.data);
      } catch (error) {
        if (error instanceof AccessError) return respond(error.status, error.message);
        if (error instanceof Error) {
          if (error.message === 'INVALID_INPUT') return respond(400, 'INVALID_INPUT');
          if (error.message === 'REQUEST_CONFLICT') return respond(409, 'REQUEST_CONFLICT');
          if (error.message === 'RATE_LIMITED') return respond(429, 'RATE_LIMITED');
          if (error.message === 'UNAUTHENTICATED') return respond(401, 'UNAUTHENTICATED');
        }
        return respond(503, 'UNAVAILABLE');
      }
    }
    if (url.search || request.headers.has('upgrade') || !(health || member || role) ||
        (request.method !== 'GET' && !(health && head)) ||
        (!health && env.BACKEND_READS_ENABLED !== 'true')) {
      return respond(404, 'NOT_FOUND');
    }
    if (!(env.BACKEND_READS_ENABLED === 'false' ||
          (env.BACKEND_READS_ENABLED === 'true' && env.APP_ENV !== 'production')) ||
        (env.BACKEND_WRITES_ENABLED !== 'false' && !pilotEnabled(env)) ||
        env.SIDE_EFFECTS_ENABLED !== 'false' || env.CLOUDFLARE_EMAIL_ENABLED !== 'false' ||
        !['dev', 'preview', 'production'].includes(env.APP_ENV)) return respond(503, 'UNAVAILABLE');
    try {
      const row = await env.DB.prepare('SELECT stage FROM backend_environment WHERE id = 1').first<{stage:string}>();
      if (row?.stage !== env.APP_ENV) return respond(503, 'UNAVAILABLE');
      if (health) return respond(200, 'OK');
      const user = await authenticate(request, env);
      return respond(200, 'OK', member ? membership(user, env) : { isAdmin: user.isAdmin, ready: user.ready });
    } catch (error) {
      if (error instanceof AccessError) return respond(error.status, error.message);
      return respond(503, 'UNAVAILABLE');
    }
  },
  async queue(batch) {
    // Never acknowledge work that has not been performed.
    console.info({ code: 'QUEUE_PAUSED', count: batch.messages.length });
    batch.retryAll();
  },
  async scheduled(_controller, env) {
    if (pilotEnabled(env)) await flushBookmarks(env);
  },
} satisfies ExportedHandler<Env>;
