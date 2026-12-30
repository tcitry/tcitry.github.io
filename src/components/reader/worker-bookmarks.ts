import type { createWorkerSession } from '../auth/worker-session';

type Session = ReturnType<typeof createWorkerSession>;
type Article = { pathname: string };
type Save = Article & { title: string; bookmarked: boolean; requestId: string };
type State = { bookmarked: boolean };
type List = { limit: number; cursor?: string | null };
type Page = { items: (Article & { title: string; updatedAt: number })[]; cursor: string | null };
type Query = Article | Pick<List, 'limit'>;
type Result<Q> = Q extends Article ? State : Page;
type View = { refresh(): void; cancel(): void; clear(): void };

export function validPath(path: unknown): path is string {
  return typeof path === 'string' && path.startsWith('/') && !path.includes('//')
    && !/[?#\\\u0000-\u0020\u007f]/u.test(path) && path.length <= 1024;
}
function validCursor(cursor: unknown): cursor is string | null {
  return cursor === null || typeof cursor === 'string' && /^[a-zA-Z0-9_-]{1,560}$/.test(cursor);
}
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function state(value: unknown): State {
  if (!object(value) || typeof value.bookmarked !== 'boolean') throw Error('UNAVAILABLE');
  return { bookmarked: value.bookmarked };
}
function page(value: unknown, limit: number): Page {
  if (!object(value) || !Array.isArray(value.items) || value.items.length > limit ||
      !validCursor(value.cursor)) throw Error('UNAVAILABLE');
  const items = value.items.map((item: unknown) => {
    if (!object(item) || !validPath(item.pathname) || typeof item.title !== 'string' ||
        typeof item.updatedAt !== 'number' || !Number.isSafeInteger(item.updatedAt)) throw Error('UNAVAILABLE');
    return { pathname: item.pathname, title: item.title, updatedAt: item.updatedAt };
  });
  return { items, cursor: value.cursor };
}

// Frames carry only an invalidation version. Never populate a view from SSE.
async function consume(stream: ReadableStream<Uint8Array>, signal: AbortSignal, refresh: () => void,
  named?: 'invalidate') {
  const reader = stream.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let pending = '';
  let last = -1; // The first frame on every new connection must force a read.
  signal.addEventListener('abort', cancel, { once: true });
  try {
    if (signal.aborted) { cancel(); return; }
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done || signal.aborted) return;
      if (value.byteLength > 65_536) throw Error('INVALID_FRAME');
      pending += decoder.decode(value, { stream: true });
      const frames = pending.split(/\r?\n\r?\n/);
      pending = frames.pop()!;
      if (pending.length > 1024) throw Error('INVALID_FRAME');
      for (const frame of frames) {
        if (!frame || frame.startsWith(':')) continue;
        const payload = named ? frame.replace(/^event: invalidate\r?\n/, '') : frame;
        if (frame.length > 1024 || (named && payload === frame) || !payload.startsWith('data:')) throw Error('INVALID_FRAME');
        const event: unknown = JSON.parse(payload.slice(5));
        if (!object(event) || typeof event.version !== 'number' ||
            !Number.isSafeInteger(event.version) || event.version < 0) throw Error('INVALID_FRAME');
        if (event.version <= last || signal.aborted) continue;
        last = event.version;
        refresh();
      }
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}

// One connection per adapter, shared by the current article and the library.
export function monitorReaderEvents(session: Session, refresh: () => void, cancelReads: () => void,
  connectStream = session.bookmarkEvents, named?: 'invalidate') {
  const win = globalThis.window;
  const doc = globalThis.document;
  let connection: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  function connect() {
    if (session.signal.aborted || doc?.hidden || win?.navigator?.onLine === false) return;
    const channel = connection = new AbortController();
    const started = Date.now();
    let received = false;
    function retry() {
      if (connection !== channel || session.signal.aborted) return;
      connection = undefined;
      clearTimeout(timer);
      channel.abort();
      // A normal stream ends after ~25s. Repeated rapid closes must back off,
      // even when a proxy delivers an initial frame before disconnecting.
      if (received && Date.now() - started >= 20_000) failures = 0;
      const delay = Math.min(30_000, 500 * 2 ** Math.min(failures++, 6));
      timer = setTimeout(connect, delay);
      // A healthy reconnect's first frame will read from D1. Poll only if
      // no frame arrived, avoiding a duplicate read every 25 seconds.
      if (!received) refresh();
    }
    timer = setTimeout(retry, 35_000); // hung fetch or silent stream
    void connectStream(channel.signal)
      .then(stream => consume(stream, channel.signal, () => { received = true; refresh(); }, named))
      .then(retry, retry);
  }
  function pause() {
    clearTimeout(timer);
    const old = connection;
    connection = undefined;
    old?.abort();
    cancelReads();
  }
  function resume() {
    pause();
    if (doc?.hidden || win?.navigator?.onLine === false) return;
    failures = 0;
    refresh();
    connect();
  }
  win?.addEventListener('offline', pause);
  win?.addEventListener('pagehide', pause);
  win?.addEventListener('online', resume);
  win?.addEventListener('pageshow', resume);
  doc?.addEventListener('visibilitychange', resume);
  connect();
  return () => {
    pause();
    win?.removeEventListener('offline', pause);
    win?.removeEventListener('pagehide', pause);
    win?.removeEventListener('online', resume);
    win?.removeEventListener('pageshow', resume);
    doc?.removeEventListener('visibilitychange', resume);
  };
}

export function createWorkerBookmarks(session: Session) {
  session.signal.throwIfAborted();
  const lifetime = new AbortController();
  const views = new Set<View>();
  const refresh = () => views.forEach(view => view.refresh());
  let stop: (() => void) | undefined;
  let writes = Promise.resolve();
  const detach = session.onClose(close);

  function close() {
    if (lifetime.signal.aborted) return;
    lifetime.abort();
    stop?.();
    detach();
    for (const view of views) {
      view.cancel();
      try { view.clear(); } catch { /* Other subscribers still need to clear. */ }
    }
    views.clear();
  }

  async function get({ pathname }: Article, signal = lifetime.signal) {
    if (!validPath(pathname)) throw Error('INVALID_INPUT');
    const value = await session.bookmark('get', { pathname }, signal);
    signal.throwIfAborted();
    return state(value);
  }
  async function list({ limit, cursor }: List, signal = lifetime.signal) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 50 ||
        (cursor !== undefined && !validCursor(cursor))) throw Error('INVALID_INPUT');
    const value = await session.bookmark('list', { limit, cursor }, signal);
    signal.throwIfAborted();
    return page(value, limit);
  }
  async function set({ pathname, title, bookmarked, requestId }: Save) {
    if (!validPath(pathname) || typeof title !== 'string' || !title.trim() || title.trim().length > 240 ||
        /[\u0000-\u001f\u007f\ud800-\udfff]/u.test(title.trim()) ||
        typeof bookmarked !== 'boolean' || typeof requestId !== 'string' ||
        !/^[A-Za-z0-9_-]{16,100}$/.test(requestId)) throw Error('INVALID_INPUT');
    // Send absolute states in click order. An uncertain write is never replayed
    // automatically after a transport failure. A caller retry uses the same ID.
    const pending = writes.then(async () => {
      lifetime.signal.throwIfAborted();
      const value = await session.bookmark('set', { pathname, title, bookmarked, requestId }, lifetime.signal);
      lifetime.signal.throwIfAborted();
      const saved = state(value);
      refresh();
      return saved;
    });
    writes = pending.then(() => {}, () => {});
    return pending;
  }

  // Watch the first page only. On an invalidation discard subsequent pages
  // and use the new cursor, since insertions can move every page boundary.
  function watch<Q extends Query>(query: Q, onValue: (value: Result<Q> | null) => void,
    onError?: (error: Error) => void) {
    lifetime.signal.throwIfAborted();
    const args: Query = 'pathname' in query ? { pathname: query.pathname } : { limit: query.limit };
    if ('pathname' in args ? !validPath(args.pathname) :
        (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 50)) throw Error('INVALID_INPUT');
    let active: AbortController | undefined;
    function cancel() {
      active?.abort();
      active = undefined;
    }
    const view: View = {
      cancel, clear: () => onValue(null),
      refresh() {
        cancel();
        const request = active = new AbortController();
        const load = 'pathname' in args ? get(args, request.signal) : list(args, request.signal);
        void load.then(value => {
          if (active === request) onValue(value as Result<Q>);
        }, error => {
          if (active === request) onError?.(error);
        });
      },
    };
    views.add(view);
    view.refresh();
    // The first synchronous session check can itself revoke access.
    if (!stop && !lifetime.signal.aborted) {
      const dispose = monitorReaderEvents(session, refresh, () => views.forEach(item => item.cancel()));
      if (lifetime.signal.aborted) dispose();
      else stop = dispose;
    }
    return () => {
      cancel();
      if (views.delete(view) && !views.size) {
        stop?.();
        stop = undefined;
      }
    };
  }

  const join = (signal?: AbortSignal) => signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal;
  return { get: (args: Article, signal?: AbortSignal) => get(args, join(signal)),
    list: (args: List, signal?: AbortSignal) => list(args, join(signal)), set, watch, close };
}
