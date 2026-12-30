import { DurableObject } from 'cloudflare:workers';

type LocalEnv = Env & { BOOKMARK_PILOT?: string };

// This opt-in is absent from generated configurations, including preview.
export function pilotEnabled(env: LocalEnv) {
  return env.APP_ENV === 'dev' && env.BOOKMARK_PILOT === 'isolated-v1'
    && env.BACKEND_READS_ENABLED === 'true' && env.BACKEND_WRITES_ENABLED === 'true'
    && env.SIDE_EFFECTS_ENABLED === 'false' && env.CLOUDFLARE_EMAIL_ENABLED === 'false';
}

function room(env: Env, owner: string, scope: string) {
  return env.REALTIME.getByName(scope + ':' + owner);
}

// Bound receipt creation even for no-op writes. This request ceiling is
// independent of the D1 bucket charging only committed business changes.
export async function admitReaderWrite(env: Env, owner: string) {
  const response = await room(env, owner, 'reader-attempts').fetch('https://internal.invalid/admit', { method: 'POST' });
  if (response.status === 429) throw Error('RATE_LIMITED');
  if (response.status !== 204) throw Error('UNAVAILABLE');
}

// The backend authenticates each fetch. Never forward cookies, bearer tokens,
// pathnames, account identifiers or bookmark contents to the response stream.
export function subscribe(env: Env, owner: string, expiresAt: number, scope = 'bookmarks') {
  return room(env, owner, scope).fetch('https://internal.invalid/subscribe', {
    headers: { 'x-session-expires': String(expiresAt),
      ...((scope === 'social' || scope === 'social-article') && { 'x-event-type': 'invalidate' }) },
  });
}

export class RealtimeRoom extends DurableObject<Env> {
  private readonly listeners = new Set<(version: number) => void>();

  async fetch(request: Request) {
    if (!pilotEnabled(this.env)) return new Response(null, { status: 404 });
    if (request.url === 'https://internal.invalid/admit' && request.method === 'POST') {
      const allowed = this.ctx.storage.transactionSync(() => {
        const kv = this.ctx.storage.kv;
        const minute = Math.floor(Date.now() / 60_000);
        const previous = kv.get<{ minute: number; count: number }>('attempts');
        const count = previous?.minute === minute ? previous.count : 0;
        if (count >= 120) return false;
        kv.put('attempts', { minute, count: count + 1 });
        return true;
      });
      return new Response(null, { status: allowed ? 204 : 429 });
    }
    if (request.url === 'https://internal.invalid/invalidate' && request.method === 'POST') {
      const version = this.ctx.storage.transactionSync(() => {
        const next = (this.ctx.storage.kv.get<number>('version') ?? 0) + 1;
        this.ctx.storage.kv.put('version', next);
        return next;
      });
      for (const push of this.listeners) push(version);
      return new Response(null, { status: 204 });
    }
    if (request.url !== 'https://internal.invalid/subscribe' || request.method !== 'GET') {
      return new Response(null, { status: 404 });
    }
    const expiresAt = Number(request.headers.get('x-session-expires'));
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) return new Response(null, { status: 401 });
    if (this.listeners.size >= 32) return new Response(null, { status: 429 });
    const encoder = new TextEncoder();
    const prefix = request.headers.get('x-event-type') === 'invalidate' ? 'event: invalidate\n' : '';
    let cancel: () => void;
    const body = new ReadableStream<Uint8Array>({
      start: controller => {
        const finish = () => {
          cancel();
          controller.close();
        };
        const timer = setTimeout(finish, Math.min(25_000, expiresAt - Date.now()));
        const push = (version: number) => {
          if (Date.now() >= expiresAt || (controller.desiredSize ?? 0) <= 0) return finish();
          controller.enqueue(encoder.encode(prefix + 'data: ' + JSON.stringify({ version }) + '\n\n'));
        };
        cancel = () => {
          clearTimeout(timer);
          this.listeners.delete(push);
        };
        this.listeners.add(push);
        push(this.ctx.storage.kv.get<number>('version') ?? 0);
      },
      cancel: () => cancel(),
    });
    return new Response(body, { headers: {
      'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'private, no-store, no-transform',
      'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff',
    } });
  }
}

// This pilot dispatches only private invalidations. Duplicates can request
// another read, never repeat an application mutation or deliver a message.
export async function flushBookmarks(env: Env, owner?: string) {
  if (!pilotEnabled(env)) return;
  const stage = await env.DB.prepare('SELECT stage FROM backend_environment WHERE id=1').first('stage');
  if (stage !== 'dev') return;
  const events = await env.DB.prepare(
    "SELECT o.id, o.generation, o.kind, o.revision, r.owner FROM outbox o JOIN operation_receipts r ON r.result_id=o.resource_id " +
    "WHERE ((o.kind='bookmark.changed' AND r.action='bookmark.set') OR (o.kind='reader.changed' " +
    "AND r.action IN ('reader.setReadingMark','reader.clearReadingMark','reader.createTextAnnotation','reader.deleteTextAnnotation'))) " +
    "AND o.status='ready' AND o.next_at<=? " +
    "AND (? IS NULL OR r.owner=?) ORDER BY o.next_at,o.id LIMIT 20"
  ).bind(Date.now(), owner ?? null, owner ?? null).all<{
    id: string; generation: number; owner: string; kind: string; revision: string;
  }>();
  for (const event of events.results) {
    let ok = false;
    try {
      const scopes = event.kind === 'bookmark.changed' ? ['bookmarks'] : ['reader', 'article:' + event.revision];
      if (scopes.length > 1 && !/^[a-f0-9]{64}$/.test(event.revision)) throw Error('INVALID_REVISION');
      const responses = await Promise.all(scopes.map(scope =>
        room(env, event.owner, scope).fetch('https://internal.invalid/invalidate', { method: 'POST' })));
      ok = responses.every(response => response.status === 204);
    } catch { /* The event stays eligible for a later scheduled delivery. */ }
    const now = Date.now();
    await env.DB.prepare("UPDATE outbox SET status=?,next_at=?,updated_at=?,delivery_attempts=delivery_attempts+1 " +
      "WHERE id=? AND generation=? AND status='ready' AND kind=?")
      .bind(ok ? 'accepted' : 'ready', ok ? null : now + 15000, now, event.id, event.generation, event.kind).run();
  }
}
