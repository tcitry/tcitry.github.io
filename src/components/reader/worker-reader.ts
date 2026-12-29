import type {createWorkerSession} from '../auth/worker-session';
import type {AnnotationType} from './annotation-filters';
import type {ReadingListStatus, ReadingMarkRow} from './reading-list';
import {createWorkerBookmarks, monitorReaderEvents, validPath} from './worker-bookmarks';

export type Session = ReturnType<typeof createWorkerSession>;
type Path = {pathname: string};
type Article = Path & {title: string};
type Bookmark = Article & {updatedAt: number};
type Selection = Article & {type: AnnotationType; quote: string; prefix: string; suffix: string};
type Annotation = Selection & {id: string; note: string | null; updatedAt: number};
export type Results = {
  getPage: {bookmarked: boolean};
  getReadingMark: {status: ReadingListStatus | null};
  listPageTextAnnotations: Annotation;
  listLibrary: Bookmark;
  listReadingMarks: ReadingMarkRow;
  listTextAnnotations: Annotation;
};
export type Filters = {
  getPage: Path;
  getReadingMark: Path;
  listPageTextAnnotations: Path;
  listLibrary: Record<string, never>;
  listReadingMarks: {status?: ReadingListStatus};
  listTextAnnotations: {type?: AnnotationType};
};
export type Writes = {
  setBookmark: Article & {bookmarked: boolean};
  setReadingMark: Article & {status: ReadingListStatus};
  clearReadingMark: Path;
  createTextAnnotation: Selection & {note?: string};
  deleteTextAnnotation: {id: string};
};
export const api = {reader: {
  getPage: 'getPage', getReadingMark: 'getReadingMark', listPageTextAnnotations: 'listPageTextAnnotations',
  listLibrary: 'listLibrary', listReadingMarks: 'listReadingMarks', listTextAnnotations: 'listTextAnnotations',
  setBookmark: 'setBookmark', setReadingMark: 'setReadingMark', clearReadingMark: 'clearReadingMark',
  createTextAnnotation: 'createTextAnnotation', deleteTextAnnotation: 'deleteTextAnnotation',
}} as const;

type Row = Results[keyof Results];
type Status = 'LoadingFirstPage' | 'LoadingMore' | 'CanLoadMore' | 'Exhausted';
type Snapshot<T> = {results: T[]; status: Status; failed: boolean};
type Resource<T> = {
  subscribe(listener: () => void): () => void;
  getSnapshot(): Snapshot<T>;
  refresh(): void;
  loadMore(count: number): void;
  cancel(): void;
  clear(): void;
};
type Connection = {views: Set<Resource<Row>>; stop: () => void};

function check(value: unknown): asserts value {
  if (!value) throw Error('INVALID_RESPONSE');
}
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function status(value: unknown): value is ReadingListStatus {
  return value === 'later' || value === 'skimmed' || value === 'read' || value === 'studied';
}
function article(row: unknown): Bookmark {
  check(object(row) && validPath(row.pathname) && typeof row.title === 'string' &&
    typeof row.updatedAt === 'number' && Number.isSafeInteger(row.updatedAt) && Math.abs(row.updatedAt) <= 8.64e15);
  return {pathname: row.pathname, title: row.title, updatedAt: row.updatedAt};
}
function annotation(row: unknown): Annotation {
  const base = article(row);
  check(object(row) && typeof row.id === 'string' && row.id &&
    (row.type === 'note' || row.type === 'highlight') && typeof row.quote === 'string' &&
    typeof row.prefix === 'string' && typeof row.suffix === 'string' &&
    (row.note === null || typeof row.note === 'string'));
  return {...base, id: row.id, type: row.type, quote: row.quote, prefix: row.prefix, suffix: row.suffix, note: row.note};
}

export function createWorkerReader(session: Session) {
  const bookmarks = createWorkerBookmarks(session);
  const cache = new Map<string, Resource<Row>>();
  const channels = new Map<string, Connection>();
  const lifetime = new AbortController();
  const detach = session.onClose(close);

  function close() {
    if (lifetime.signal.aborted) return;
    lifetime.abort();
    detach();
    bookmarks.close();
    for (const stream of channels.values()) stream.stop();
    channels.clear();
    for (const view of cache.values()) view.clear();
    cache.clear();
  }

  function attach(scope: string, view: Resource<Row>) {
    let channel = channels.get(scope);
    if (!channel) {
      const views = new Set<Resource<Row>>();
      const connect = scope === 'bookmarks' ? session.bookmarkEvents :
        (signal: AbortSignal) => session.readerEvents(signal, scope === 'account' ? undefined : scope);
      const stop = monitorReaderEvents(session,
        () => views.forEach(v => v.refresh()), () => views.forEach(v => v.cancel()), connect);
      if (lifetime.signal.aborted) { stop(); return; }
      channel = {views, stop};
      channels.set(scope, channel);
    }
    channel.views.add(view);
  }

  // Share identical queries within one provider. A scope owns exactly one SSE
  // connection, even if the toolbar and the painter are mounted together.
  function resource<K extends keyof Results>(name: K, filter: Filters[K], limit = 20): Resource<Results[K]> {
    lifetime.signal.throwIfAborted();
    const pathname = 'pathname' in filter ? filter.pathname : undefined;
    const mark = 'status' in filter ? filter.status : undefined;
    const type = 'type' in filter ? filter.type : undefined;
    const page = name === 'getPage' || name === 'getReadingMark' || name === 'listPageTextAnnotations';
    if ((page && !validPath(pathname)) || !Number.isInteger(limit) || limit < 1 || limit > 50 ||
        (mark !== undefined && !status(mark)) || (type !== undefined && type !== 'note' && type !== 'highlight')) {
      throw Error('INVALID_INPUT');
    }
    const key = JSON.stringify([name, pathname, mark, type, limit]);
    const existing = cache.get(key);
    if (existing) return existing as Resource<Results[K]>;
    const scope = name === 'getPage' || name === 'listLibrary' ? 'bookmarks' : pathname ?? 'account';
    const listeners = new Set<() => void>();
    let current: Snapshot<Row> = {results: [], status: 'LoadingFirstPage', failed: false};
    let pages = 0;
    let cursor: string | null = null;
    let active: AbortController | undefined;
    let boundaries = new Set<string>();

    async function load(signal: AbortSignal, cursor: string | null): Promise<{items: Row[]; cursor: string | null}> {
      if (name === 'listLibrary') return bookmarks.list({limit, cursor}, signal);
      if (name === 'getPage') return {items: [await bookmarks.get({pathname: pathname!}, signal)], cursor: null};
      if (name === 'getReadingMark') {
        const result = await session.reader(name, {pathname}, signal);
        check(object(result) && (result.status === null || status(result.status)));
        return {items: [{status: result.status}], cursor: null};
      }
      const body = name === 'listPageTextAnnotations' ? {pathname} :
        name === 'listReadingMarks' ? {limit, cursor, status: mark} : {limit, cursor, type};
      const result = await session.reader(name, body, signal);
      check(object(result) && Array.isArray(result.items));
      if (name === 'listPageTextAnnotations') {
        check(result.items.length <= 200);
        return {items: result.items.map(annotation), cursor: null};
      }
      check(result.items.length <= limit && (result.cursor === null ||
        typeof result.cursor === 'string' && /^[a-zA-Z0-9_-]{1,560}$/.test(result.cursor)));
      const items = result.items.map((row: unknown) => {
        if (name === 'listReadingMarks') {
          check(object(row) && status(row.status) && (!mark || row.status === mark));
          return {...article(row), status: row.status};
        }
        const item = annotation(row);
        check(!type || item.type === type);
        return item;
      });
      return {items, cursor: result.cursor};
    }

    function publish(next: Snapshot<Row>) {
      current = next;
      listeners.forEach(listener => listener());
    }
    function cancel() {
      active?.abort();
      active = undefined;
    }
    async function read(more = false) {
      if (!listeners.size || lifetime.signal.aborted) return;
      cancel();
      const request = active = new AbortController();
      const next = more ? current.results.slice() : [];
      const visited = more ? new Set(boundaries) : new Set<string>();
      let position = more ? cursor : null;
      let count = more ? pages : 0;
      // Rebuild every visible page from its new predecessor after a write.
      // Never append an old cursor to a refreshed first page.
      const goal = more ? pages + 1 : Math.max(pages, 1);
      if (more || current.failed) publish({...current, failed: false,
        status: more ? 'LoadingMore' : pages ? current.status : 'LoadingFirstPage'});
      try {
        do {
          const page = await load(request.signal, position);
          if (active !== request) return;
          next.push(...page.items);
          count++;
          position = page.cursor;
          if (position !== null) {
            check(!visited.has(position));
            visited.add(position);
          }
        } while (position !== null && count < goal);
        pages = count;
        cursor = position;
        boundaries = visited;
        publish({results: next, status: cursor ? 'CanLoadMore' : 'Exhausted', failed: false});
      } catch {
        if (active === request) publish({...current, status: cursor ? 'CanLoadMore' : 'Exhausted', failed: true});
      } finally {
        if (active === request) active = undefined;
      }
    }
    const view: Resource<Row> = {
      getSnapshot: () => current,
      refresh: () => { void read(); },
      cancel,
      clear() {
        cancel();
        pages = 0;
        cursor = null;
        boundaries.clear();
        publish({results: [], status: 'LoadingFirstPage', failed: false});
      },
      loadMore(count) {
        if (count === limit && !active && cursor) void read(true);
      },
      subscribe(listener) {
        if (lifetime.signal.aborted) return () => {};
        listeners.add(listener);
        if (listeners.size === 1) {
          cache.set(key, view);
          attach(scope, view);
          view.refresh();
        }
        return () => {
          listeners.delete(listener);
          if (listeners.size) return;
          view.clear();
          if (cache.get(key) === view) cache.delete(key);
          const channel = channels.get(scope);
          if (channel?.views.delete(view) && !channel.views.size) {
            channel.stop();
            channels.delete(scope);
          }
        };
      },
    };
    cache.set(key, view);
    return view as Resource<Results[K]>;
  }

  let writes = Promise.resolve();
  function mutate<K extends keyof Writes>(name: K, input: Writes[K]) {
    const body = {...input, requestId: crypto.randomUUID()};
    const pending = writes.then(async () => {
      const {signal} = lifetime;
      signal.throwIfAborted();
      if (name === 'setBookmark') {
        await bookmarks.set(body as Writes['setBookmark'] & {requestId: string});
      } else {
        const value = await session.reader(name, body, signal);
        check(object(value));
        if (name === 'createTextAnnotation') check(typeof value.id === 'string' && value.id);
        else if (name === 'deleteTextAnnotation') check(value.deleted === true);
        else check(value.status === null || status(value.status));
      }
      signal.throwIfAborted();
      for (const [scope, stream] of channels) {
        if ((scope === 'bookmarks') === (name === 'setBookmark')) stream.views.forEach(view => view.refresh());
      }
    });
    writes = pending.catch(() => {});
    return pending;
  }
  return {resource, mutate, close};
}
