// Cloudflare reader surfaces, including the launcher outside the sidebar.
import {
  createContext, useCallback, useContext, useLayoutEffect, useState, useSyncExternalStore, type ReactNode,
} from 'react';
import {resetAnnotationSaveState} from '../../scripts/annotation-draft.mjs';
import {bindReaderDrafts, type DraftStorage} from './worker-reader-drafts';
import {createWorkerReader, type Filters, type Results, type Session, type Writes} from './worker-reader';

export {api} from './worker-reader';
export type AnnotationId = string;
type Props = {
  session: Session | null;
  children: ReactNode;
  onSignIn?: () => void;
  onRetry?: () => void;
};
type Binding = Pick<Props, 'onRetry'> & {
  client: ReturnType<typeof createWorkerReader> | null;
  key: string | null;
  storage: DraftStorage | null;
  clerk: {openSignIn: () => void};
};
const Context = createContext<Binding | null>(null);
const keys = new WeakMap<Session, string>();
let sequence = 0;
const noop = () => {};
const idleSubscribe = () => noop;
const empty = {results: [] as never[], status: 'Exhausted' as const, failed: false};
const idle = () => empty;

function tabStorage() {
  try { return window.sessionStorage; }
  catch { return null; }
}

type Bound = Pick<Binding, 'client' | 'storage'>;
type Shared = {users: number; ready: Promise<Bound>; close: () => void};
const shared = new WeakMap<Session, Shared>();

// Keep one draft handoff and one set of event streams across React roots.
// Otherwise comments can consume a selection before the notes panel opens.
function createBinding(session: Session | null): Shared {
  const lifetime = new AbortController();
  let client: Binding['client'] = null;
  const ready = bindReaderDrafts(session, tabStorage(), lifetime.signal).then(storage => {
    if (!lifetime.signal.aborted && !session?.signal.aborted) client = session && createWorkerReader(session);
    return {client, storage};
  });
  return {users: 0, ready, close() {
    lifetime.abort();
    client?.close();
    resetAnnotationSaveState();
    delete document.documentElement.dataset.pendingAnnotation;
  }};
}

function BoundReader({session, identity, children, onRetry, onSignIn = noop}: Props & {identity: string | null}) {
  const [bound, setBound] = useState<Bound | null>(null);
  useLayoutEffect(() => {
    const binding = (session && shared.get(session)) ?? createBinding(session);
    if (session) shared.set(session, binding);
    binding.users++;
    let mounted = true;
    void binding.ready.then(value => {
      if (mounted && !session?.signal.aborted) setBound(value);
    });
    return () => {
      mounted = false;
      if (--binding.users) return;
      if (session) shared.delete(session);
      binding.close();
    };
  }, [session]);
  if (!bound) return null;
  return <Context.Provider value={{...bound, key: identity, clerk: {openSignIn: onSignIn}, onRetry}}>
    {children}
  </Context.Provider>;
}

// The owner creates/closes the Clerk session. Key by object identity so that
// even A -> B -> A never restores an old component, cache or unsaved note.
export function WorkerReaderProvider(props: Props) {
  const {session} = props;
  const subscribe = useCallback((notify: () => void) => session?.onClose(notify) ?? noop, [session]);
  const closed = useSyncExternalStore(subscribe, () => session?.signal.aborted ?? false, () => false);
  const active = closed ? null : session;
  if (active && !keys.has(active)) keys.set(active, 'reader-' + ++sequence);
  const identity = active ? keys.get(active)! : null;
  return <BoundReader {...props} key={identity ?? 'anonymous'} identity={identity} session={active} />;
}

function useBinding() {
  const binding = useContext(Context);
  if (!binding) throw Error('WORKER_READER_PROVIDER_REQUIRED');
  return binding;
}

export function useReaderIdentity() {
  const {key} = useBinding();
  return {isLoaded: true, isSignedIn: !!key, userId: key, sessionId: key};
}
export function useReaderAuth() {
  return {isAuthenticated: !!useBinding().client, isLoading: false};
}
export function useReaderRetry() { return useBinding().onRetry; }
export function useReaderClerk() { return useBinding().clerk; }
export function useReaderStorage() { return useBinding().storage; }
export function ReaderSession({children}: {children: ReactNode; fallback?: ReactNode}) {
  return <>{children}</>;
}
export function ReaderSignIn({title, description, action}: {title: string; description: string; action?: boolean}) {
  const clerk = useReaderClerk();
  return <div className="reader-account-hint">
    <p>{title}</p><p>{description}</p>
    {action && <button type="button" onClick={() => clerk.openSignIn()}>登录</button>}
  </div>;
}

function useResource<K extends keyof Results>(name: K, args: Filters[K] | 'skip', limit = 20) {
  const {client} = useBinding();
  const view = client && args !== 'skip' ? client.resource(name, args, limit) : null;
  const state = useSyncExternalStore(view?.subscribe ?? idleSubscribe, view?.getSnapshot ?? idle, idle);
  return {...state, retry: view?.refresh ?? noop, loadMore: view?.loadMore ?? noop};
}

export function useReaderQuery<K extends 'getPage' | 'getReadingMark' | 'listPageTextAnnotations'>(
  name: K, args: Filters[K] | 'skip',
) {
  const view = useResource(name, args);
  type Data = K extends 'listPageTextAnnotations' ? Results[K][] : Results[K];
  const value = view.status === 'LoadingFirstPage' || args === 'skip' ? undefined :
    name === 'listPageTextAnnotations' ? view.results : view.results[0];
  return {data: value as Data | undefined, failed: view.failed, retry: view.retry};
}

export function useReaderList<K extends 'listLibrary' | 'listReadingMarks' | 'listTextAnnotations'>(
  name: K, args: Filters[K], options: {initialNumItems: number},
) {
  return useResource(name, args, options.initialNumItems);
}

export function useReaderMutation<K extends keyof Writes>(name: K) {
  const {client} = useBinding();
  return useCallback((input: Writes[K]) => client ? client.mutate(name, input) :
    Promise.reject(Error('UNAUTHENTICATED')), [name, client]);
}
