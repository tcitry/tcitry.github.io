import {type createWorkerSession, publicSocial} from '../auth/worker-session';
import {monitorReaderEvents, validPath} from '../reader/worker-bookmarks';
import {SocialError} from './worker-social-errors';
import {check, id, object, row, type Args, type Result, type Rows, type Writes} from './worker-social-model';

export type Session = ReturnType<typeof createWorkerSession>;
type State<T> = {results: T[]; status: 'LoadingFirstPage' | 'CanLoadMore' | 'LoadingMore' | 'Exhausted'; failed: boolean};
type Resource<T> = {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => State<T>;
  refresh: () => void;
  loadMore: (limit: number) => void;
  clear: () => void;
  cancel: () => void;
};
type View = Resource<Rows[keyof Rows]>;
type Channel = {views: Set<View>; stop: () => void};

function pollSummary(refresh: () => void, cancel: () => void) {
  const win = globalThis.window;
  const doc = globalThis.document;
  const run = () => {
    if (doc?.hidden || win?.navigator?.onLine === false) cancel();
    else refresh();
  };
  const timer = setInterval(run, 30_000);
  doc?.addEventListener('visibilitychange', run);
  win?.addEventListener('online', run);
  win?.addEventListener('pageshow', run);
  return () => {
    clearInterval(timer);
    doc?.removeEventListener('visibilitychange', run);
    win?.removeEventListener('online', run);
    win?.removeEventListener('pageshow', run);
    cancel();
  };
}

export function createWorkerSocial(session: Session | null) {
  session?.signal.throwIfAborted();
  const lifetime = new AbortController();
  const cache = new Map<string, View>();
  const channels = new Map<string, Channel>();
  const detach = session?.onClose(close);
  let queue = Promise.resolve();

  function close() {
    if (lifetime.signal.aborted) return;
    lifetime.abort();
    detach?.();
    for (const channel of channels.values()) channel.stop();
    channels.clear();
    for (const view of cache.values()) view.clear();
    cache.clear();
  }

  function attach(scope: string, view: View) {
    let channel = channels.get(scope);
    if (!channel) {
      const views = new Set<View>();
      const refresh = () => views.forEach(entry => entry.refresh());
      const cancel = () => views.forEach(entry => entry.cancel());
      const stop = !session ? pollSummary(refresh, cancel) : monitorReaderEvents(session, refresh, cancel,
        async signal => {
          const response = await session.socialEvents(signal, scope === 'account' ? undefined : scope);
          if (!response.body) throw Error('UNAVAILABLE');
          return response.body;
        }, 'invalidate');
      if (lifetime.signal.aborted) {stop(); return;}
      channel = {views, stop};
      channels.set(scope, channel);
    }
    channel.views.add(view);
  }

  function resource<K extends keyof Rows>(name: K, args: Args<K>, limit = 0): Resource<Rows[K]> {
    lifetime.signal.throwIfAborted();
    if (!session && name !== 'comments.getSummary') throw Error('UNAUTHENTICATED');
    const article = name === 'comments.getSummary' || name === 'comments.getMyLike' || name === 'comments.list';
    const thread = name === 'consultations.getThread' || name === 'consultations.listMessages';
    const pathname = 'pathname' in args ? args.pathname : undefined;
    const threadId = 'threadId' in args ? args.threadId : undefined;
    if ((article && !validPath(pathname)) || (thread && !id(threadId)) ||
        !Number.isInteger(limit) || limit < 0 || limit > 50) throw Error('INVALID_INPUT');
    const scope = article ? pathname! : 'account';
    const input = article ? {pathname} : thread ? {threadId} : {};
    const key = JSON.stringify([name, input, limit]);
    const existing = cache.get(key);
    if (existing) return existing as Resource<Rows[K]>;
    const initial: State<Rows[K]> = {results: [], status: 'LoadingFirstPage', failed: false};
    const listeners = new Set<() => void>();
    let current = initial;
    let active: AbortController | undefined;
    let boundaries: string[] = [];
    let cursor: string | null = null;

    function publish(state: State<Rows[K]>) {
      current = state;
      listeners.forEach(listener => listener());
    }
    function cancel() {
      active?.abort();
      active = undefined;
    }
    function clear() {
      cancel();
      cursor = null;
      boundaries = [];
      publish(initial);
    }
    async function get(signal: AbortSignal, after: string | null) {
      if (name === 'comments.getSummary') return publicSocial(name, input, signal);
      if (!session) throw Error('UNAUTHENTICATED');
      if (name === 'membership.getConsultationRole') return session.read('consultation-role', signal);
      if (name === 'membership.getMyMembership') return session.read('membership', signal);
      return session.social(name, !limit ? input : {...input, paginationOpts: {numItems: limit, cursor: after}}, signal);
    }
    async function read(more = false) {
      if (!listeners.size || lifetime.signal.aborted) return;
      cancel();
      const request = active = new AbortController();
      const failed = () => {
        if (request !== active) return;
        active = undefined;
        // Dropping an already loaded *public count* unmounts the editor.
        // Keep it across transient failures, never private rows or permissions.
        if (name === 'comments.getSummary' && current.results.length) return;
        cursor = null;
        boundaries = [];
        publish({...initial, failed: true});
      };
      const timer = setTimeout(() => {request.abort(); failed();}, 15_000);
      request.signal.addEventListener('abort', () => clearTimeout(timer), {once:true});
      const pageEnds = more ? boundaries.slice() : [];
      const rows = more ? current.results.slice() : [];
      let next = more ? cursor : null;
      // Always re-walk the visible prefix using fresh page boundaries. A new
      // message or deletion can shift every page, including the linked parent.
      const target = more ? boundaries.length + 1 : Math.max(boundaries.length, 1);
      if (more) publish({...current, status: 'LoadingMore'});
      else if (current.failed) publish(initial);
      try {
        do {
          const value = await get(request.signal, next);
          if (request !== active) return;
          request.signal.throwIfAborted();
          if (!limit) {
            rows.push(row(name, value));
            if (name === 'consultations.getThread') check(object(value) && value._id === threadId);
            break;
          }
          check(object(value) && Array.isArray(value.page) && value.page.length <= limit &&
            typeof value.isDone === 'boolean' && typeof value.continueCursor === 'string');
          next = value.isDone ? null : value.continueCursor;
          if (next !== null) check(/^[a-zA-Z0-9_-]{1,560}$/.test(next) && !pageEnds.includes(next));
          pageEnds.push(next ?? '');
          rows.push(...value.page.map(item => row(name, item)));
        } while (next !== null && pageEnds.length < target);
        boundaries = pageEnds;
        cursor = next;
        publish({results: rows, status: cursor === null ? 'Exhausted' : 'CanLoadMore', failed: false});
      } catch {
        failed();
      } finally {
        clearTimeout(timer);
        if (request === active) active = undefined;
      }
    }
    const view: Resource<Rows[K]> = {
      getSnapshot: () => current, clear, cancel, refresh: () => {void read();},
      loadMore(n) {if (n === limit && cursor && !active) void read(true);},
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
          clear();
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
    return view;
  }

  // One intent belongs to one mounted editor/button. Keep its ID for an
  // uncertain retry. Changed content, parent or image order gets a new ID.
  function mutation<K extends keyof Writes>(name: K) {
    const needsKey = ['comments.add','comments.setLike','comments.setCommentLike'].includes(name);
    let retry: {fingerprint: string; requestId: string} | undefined;
    return (input: Writes[K]) => {
      const fingerprint = JSON.stringify(input);
      const intent = needsKey ? (retry?.fingerprint === fingerprint ? retry :
        {fingerprint, requestId: crypto.randomUUID()}) : undefined;
      retry = intent;
      const body = JSON.parse(fingerprint);
      if (intent) body.requestId = intent.requestId;
      const pending = queue.then(async () => {
        if (!session || lifetime.signal.aborted) throw Error('UNAUTHENTICATED');
        const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(30_000)]);
        try {
          const value = await session.social<Result<K>>(name, body, signal);
          signal.throwIfAborted();
          if (name === 'comments.add' || name === 'consultations.start' ||
              name === 'consultations.send' || name === 'consultations.reply') check(id(value));
          // A retry returns current state, possibly changed on a second device.
          if (name === 'comments.setLike' || name === 'comments.setCommentLike') check(typeof value === 'boolean');
          if (retry === intent) retry = undefined;
          if (name !== 'comments.syncMyAuthorImage' || (object(value) && value.updated)) {
            for (const channel of channels.values()) channel.views.forEach(view => view.refresh());
          }
          return value;
        } catch (error) {
          throw new SocialError(error);
        }
      });
      queue = pending.then(() => {}, () => {});
      return pending;
    };
  }
  return {resource, mutation, close};
}
