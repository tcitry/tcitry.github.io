import {createContext, useContext, useMemo, useSyncExternalStore} from 'react';
import type {createWorkerSocial, Session} from './worker-social';
import type {Args, Lists, Queries, Rows, Writes} from './worker-social-model';
import {SocialError} from './worker-social-errors';

export {api} from './worker-social-model';
export const SocialContext = createContext<{client: ReturnType<typeof createWorkerSocial>; signedIn: boolean; session: Session | null} | null>(null);
export function socialConfigured() {return true;}

function useBinding() {
  const binding = useContext(SocialContext);
  if (!binding) throw Error('SOCIAL_PROVIDER_REQUIRED');
  return binding;
}
export function useSocialAuth() {
  return {isAuthenticated: useBinding().signedIn, isLoading: false};
}

const noop = () => {};
const idleSubscribe = () => noop;
const empty = {results: [] as never[], status: 'LoadingFirstPage' as const, failed: false};
const idle = () => empty;
function useView<K extends keyof Rows>(name: K, args: Args<K> | 'skip', limit = 0) {
  const {client} = useBinding();
  const view = args === 'skip' ? null : client.resource(name, args, limit);
  const state = useSyncExternalStore(view?.subscribe ?? idleSubscribe, view?.getSnapshot ?? idle, idle);
  return {...state, loadMore: view?.loadMore ?? noop, refresh: view?.refresh ?? noop};
}

export function useQuery<K extends keyof Queries>(name: K, args: Args<K> | 'skip' = {} as Args<K>) {
  const view = useView(name, args);
  // The conversation boundary provides an explicit retry for an unavailable
  // thread. Other widgets keep the rest of the workspace usable.
  if (view.failed && name === 'consultations.getThread') throw Error('QUERY_UNAVAILABLE');
  return view.results[0] as Queries[K] | undefined;
}
export function usePaginatedQuery<K extends keyof Lists>(name: K, args: Args<K> | 'skip',
  options: {initialNumItems: number}) {
  const view = useView(name, args, options.initialNumItems);
  // Comments own a bounded wait + resubscribe button which preserves drafts.
  if (view.failed && name !== 'comments.list') throw Error('QUERY_UNAVAILABLE');
  return view;
}

export function useMutation<K extends keyof Writes>(name: K) {
  const {client} = useBinding();
  return useMemo(() => client.mutation(name), [client, name]);
}
export {useMutation as useAction};

export function useMembership() {
  const view = useView('membership.getMyMembership', {});
  return {membership: view.results[0] ?? null, pending: !view.failed && !view.results.length,
    error: view.failed ? '会员状态暂时无法读取，请稍后重试。' : '', refresh: view.refresh};
}
export function memberError(error: unknown, fallback = '暂时无法完成操作，请稍后重试。') {
  return error instanceof SocialError && error.data.message ? error.data.message : fallback;
}
