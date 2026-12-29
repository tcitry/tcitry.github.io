import { DurableObject } from 'cloudflare:workers';

// Separate, unrouted Worker. No business routes, writes or external side effects
// until the identity checks, data migration and cutover tests have passed.
function reply(status: number, code: string, head = false) {
  return new Response(head ? null : JSON.stringify({ code }), { status, headers: {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'private, no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  } });
}

// Named classes establish independent SQLite namespaces. Neither exposes
// conversation state, RPC operations or a WebSocket upgrade in this version.
export class RealtimeRoom extends DurableObject<Env> {
  async fetch() { return reply(404, 'NOT_FOUND'); }
}

export class ChatSession extends DurableObject<Env> {
  async fetch() { return reply(404, 'NOT_FOUND'); }
}

export default {
  async fetch(request, env) {
    const head = request.method === 'HEAD';
    const start = Date.now();
    const respond = (status: number, code: string) => {
      // Never derive a request ID from an external header or log a URL.
      const requestId = crypto.randomUUID();
      const response = reply(status, code, head);
      response.headers.set('x-request-id', requestId);
      console.info({ requestId, status, code, elapsedMs: Date.now() - start });
      return response;
    };
    const url = new URL(request.url);
    if (url.pathname !== '/api/v1/health' || url.search || (!head && request.method !== 'GET')) {
      return respond(404, 'NOT_FOUND');
    }
    if (env.BACKEND_READS_ENABLED !== 'false' || env.BACKEND_WRITES_ENABLED !== 'false' ||
        env.SIDE_EFFECTS_ENABLED !== 'false' || env.CLOUDFLARE_EMAIL_ENABLED !== 'false' ||
        !['dev', 'preview', 'production'].includes(env.APP_ENV)) return respond(503, 'UNAVAILABLE');
    try {
      const row = await env.DB.prepare('SELECT stage FROM backend_environment WHERE id = 1').first<{stage:string}>();
      if (row?.stage !== env.APP_ENV) return respond(503, 'UNAVAILABLE');
      return respond(200, 'OK');
    } catch {
      return respond(503, 'UNAVAILABLE');
    }
  },
  async queue(batch) {
    // Never acknowledge work that has not been performed.
    console.info({ code: 'QUEUE_PAUSED', count: batch.messages.length });
    batch.retryAll();
  },
  async scheduled() {
    // No background work is enabled during isolation testing.
  },
} satisfies ExportedHandler<Env>;
