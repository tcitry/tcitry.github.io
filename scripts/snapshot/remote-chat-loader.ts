// Offline-only remote Durable Object chat loader.
// Never imported by worker/backend.ts or worker/index.ts. Deployed strictly to a
// disconnected target (workers_dev: false, preview_urls: false, routes: [])
// protected by a one-time 64-hex OFFLINE_IMPORT_TOKEN secret, invoked only over
// Wrangler remote service bindings, and immediately overwritten by worker/backend.ts.
import { ChatSession } from './chat-loader';
import type { Header } from '../../worker/chat/transcript';
import type { Stored } from '../../worker/chat/turn';
export { ChatSession } from './chat-loader';
export { RealtimeRoom } from '../../worker/lib/bookmark-room';

type LoaderStub = DurableObjectStub & {
  stage(header: Header, after: number, page: Stored[]): Promise<void>;
  inspectTranscript(expected: Header, before: number): Promise<unknown>;
  sealTranscript(expected: Header): Promise<void>;
};

type LoaderEnv = Env & {
  OFFLINE_IMPORT_TOKEN?: string;
};

function authorized(request: Request, expected: string | undefined): boolean {
  if (!expected || !/^[a-f0-9]{64}$/.test(expected)) return false;
  const sent = request.headers.get('x-offline-import-token') ?? '';
  if (sent.length !== 64 || !/^[a-f0-9]{64}$/.test(sent)) return false;
  let diff = 0;
  for (let i = 0; i < 64; i++) diff |= sent.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

export default {
  async fetch(request: Request, env: LoaderEnv): Promise<Response> {
    if (request.method !== 'POST' || !authorized(request, env.OFFLINE_IMPORT_TOKEN)) {
      return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } });
    }
    const path = new URL(request.url).pathname;
    const body = await request.json() as Record<string, unknown>;
    const id = body?.id;
    if (typeof id !== 'string' || !id) {
      return Response.json({ error: 'INVALID_ID' }, { status: 400 });
    }
    if (path === '/idFromName') {
      return Response.json({ objectId: String(env.CHAT.idFromName(id)) });
    }
    const stub = env.CHAT.getByName(id) as unknown as LoaderStub;
    if (path === '/stage') {
      await stub.stage(body.header as Header, body.after as number, body.page as Stored[]);
      return Response.json({ ok: true });
    }
    if (path === '/inspectTranscript') {
      return Response.json(await stub.inspectTranscript(body.expected as Header, body.before as number));
    }
    if (path === '/sealTranscript') {
      await stub.sealTranscript(body.expected as Header);
      return Response.json({ ok: true });
    }
    return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } });
  },
};
