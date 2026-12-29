import { DurableObject } from 'cloudflare:workers';
import { AccessError, authenticate, membership } from './lib/identity';

// Unrouted, with no write paths. Only the local test harness opts in to reads.
function reply(status: number, code: string, head = false, data?: object) {
  return new Response(head ? null : JSON.stringify(data ?? { code }), { status, headers: {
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
    if (url.search || request.headers.has('upgrade') || !(health || member || role) ||
        (request.method !== 'GET' && !(health && head)) ||
        (!health && env.BACKEND_READS_ENABLED !== 'true')) {
      return respond(404, 'NOT_FOUND');
    }
    if (!(env.BACKEND_READS_ENABLED === 'false' ||
          (env.BACKEND_READS_ENABLED === 'true' && env.APP_ENV !== 'production')) ||
        env.BACKEND_WRITES_ENABLED !== 'false' ||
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
  async scheduled() {
    // No background work is enabled during isolation testing.
  },
} satisfies ExportedHandler<Env>;
