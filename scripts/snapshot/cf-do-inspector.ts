// Offline / isolated-test Durable Object inspector & clean-target restorer.
// NEVER imported by worker/index.ts, worker/backend.ts, or worker/unified.ts.
// Read-only export methods refuse to instantiate missing objects or mutate state.
import { ChatSession } from '../../worker/chat/session';
import type { Header } from '../../worker/chat/transcript';
import type { Stored } from '../../worker/chat/turn';
import { RealtimeRoom } from '../../worker/lib/bookmark-room';

export type ExportedChatSession =
  | { exists: false }
  | {
      exists: true;
      objectId: string;
      header: Header;
      turns: Stored[];
      schedules: Record<string, unknown>[];
    };

export type ExportedRealtimeRoom = {
  objectId: string;
  version: number | null;
  attempts: { minute: number; count: number } | null;
};

type InspectorEnv = Env & {
  OFFLINE_EXPORT_TOKEN?: string;
};

function tableExists(sql: SqlStorage, name: string): boolean {
  return sql
    .exec<{ n: number }>("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name=?", name)
    .one().n > 0;
}

function authorized(request: Request, expected: string | undefined): boolean {
  if (!expected || !/^[a-f0-9]{64}$/.test(expected)) return false;
  const sent = request.headers.get('x-offline-export-token') ?? '';
  if (sent.length !== 64 || !/^[a-f0-9]{64}$/.test(sent)) return false;
  let diff = 0;
  for (let i = 0; i < 64; i++) diff |= sent.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

export class InspectableChatSession extends ChatSession {
  // Strictly read-only: checks table & header row without creating tables or rows.
  async exportSession(): Promise<ExportedChatSession> {
    const sql = this.ctx.storage.sql;
    if (!tableExists(sql, 'blog_meta')) return { exists: false };
    const meta = sql.exec<{ data: string }>('SELECT data FROM blog_meta WHERE id=1').toArray()[0];
    if (!meta) return { exists: false };
    const header = JSON.parse(meta.data) as Header;
    const turns = tableExists(sql, 'blog_turns')
      ? sql.exec<{ data: string }>('SELECT data FROM blog_turns ORDER BY seq ASC').toArray().map(r => JSON.parse(r.data) as Stored)
      : [];
    const schedules = tableExists(sql, 'cf_agents_schedules')
      ? sql.exec<Record<string, unknown>>('SELECT * FROM cf_agents_schedules ORDER BY id ASC').toArray()
      : [];
    return {
      exists: true,
      objectId: this.ctx.id.toString(),
      header,
      turns,
      schedules,
    };
  }

  // Clean isolated target only: refuses to overwrite an already-populated object.
  async restoreSession(record: { header: Header; turns: Stored[] }): Promise<{ objectId: string; turns: number }> {
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      sql.exec('CREATE TABLE IF NOT EXISTS blog_meta (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL)');
      sql.exec('CREATE TABLE IF NOT EXISTS blog_turns (seq INTEGER PRIMARY KEY, run TEXT UNIQUE, request TEXT UNIQUE, data TEXT NOT NULL)');
      const existing = sql.exec<{ n: number }>('SELECT count(*) AS n FROM blog_meta').one().n;
      if (existing > 0) throw Error('NOT_ISOLATED');
      sql.exec('INSERT INTO blog_meta VALUES (1, ?)', JSON.stringify(record.header));
      for (const turn of record.turns) {
        sql.exec('INSERT INTO blog_turns VALUES (?, ?, ?, ?)', turn.order, turn.id, turn.requestId, JSON.stringify(turn));
      }
    });
    return { objectId: this.ctx.id.toString(), turns: record.turns.length };
  }
}

export class InspectableRealtimeRoom extends RealtimeRoom {
  async exportRoom(): Promise<ExportedRealtimeRoom> {
    const kv = this.ctx.storage.kv;
    const version = kv.get<number>('version') ?? null;
    const attempts = kv.get<{ minute: number; count: number }>('attempts') ?? null;
    return { objectId: this.ctx.id.toString(), version, attempts };
  }

  async restoreRoom(state: { version: number | null; attempts: { minute: number; count: number } | null }): Promise<{ objectId: string }> {
    this.ctx.storage.transactionSync(() => {
      const kv = this.ctx.storage.kv;
      if (kv.get<number>('version') !== undefined || kv.get('attempts') !== undefined) {
        throw Error('NOT_ISOLATED');
      }
      if (state.version !== null) kv.put('version', state.version);
      if (state.attempts !== null) kv.put('attempts', state.attempts);
    });
    return { objectId: this.ctx.id.toString() };
  }
}

// Re-export under canonical class names for isolated test harnesses using worker bindings.
export { InspectableChatSession as ChatSession, InspectableRealtimeRoom as RealtimeRoom };

export default {
  async fetch(request: Request, env: InspectorEnv): Promise<Response> {
    if (request.method !== 'POST' || !authorized(request, env.OFFLINE_EXPORT_TOKEN)) {
      return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } });
    }
    const { pathname } = new URL(request.url);
    const body = await request.json().catch(() => null) as Record<string, unknown> | null;
    if (!body || typeof body.id !== 'string' || !body.id) {
      return Response.json({ error: 'INVALID_ID' }, { status: 400 });
    }
    if (pathname === '/id-from-name') {
      return Response.json({ objectId: String(env.CHAT.idFromName(body.id)) });
    }
    if (pathname === '/export-chat') {
      const stub = env.CHAT.getByName(body.id) as unknown as InspectableChatSession;
      return Response.json(await stub.exportSession());
    }
    if (pathname === '/restore-chat') {
      const stub = env.CHAT.getByName(body.id) as unknown as InspectableChatSession;
      return Response.json(await stub.restoreSession({ header: body.header as Header, turns: (body.turns as Stored[]) ?? [] }));
    }
    if (pathname === '/command-chat') {
      const stub = env.CHAT.getByName(body.id) as unknown as InspectableChatSession;
      return Response.json(await stub.command(
        body.binding as Parameters<InspectableChatSession['command']>[0],
        body.action as string,
        body.input as Parameters<InspectableChatSession['command']>[2],
      ));
    }
    if (pathname === '/export-room') {
      const stub = env.REALTIME.getByName(body.id) as unknown as InspectableRealtimeRoom;
      return Response.json(await stub.exportRoom());
    }
    if (pathname === '/restore-room') {
      const stub = env.REALTIME.getByName(body.id) as unknown as InspectableRealtimeRoom;
      return Response.json(await stub.restoreRoom({
        version: (body.version as number | null) ?? null,
        attempts: (body.attempts as { minute: number; count: number } | null) ?? null,
      }));
    }
    return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } });
  },
};
