// Production entry. Only an isolated build aliases this module to worker-reader-hooks.
import {useQuery, type OptionalRestArgsOrSkip} from 'convex/react';
import type {FunctionReference} from 'convex/server';
import type {Id} from '../../../convex/_generated/dataModel';

export {api} from '../../../convex/_generated/api';
export {useAuth as useReaderIdentity, useClerk as useReaderClerk} from '@clerk/react';
export {useConvexAuth as useReaderAuth, useMutation as useReaderMutation} from 'convex/react';
export {useRefreshConvexToken as useReaderRetry} from '../auth/convex-token-refresh';
export type AnnotationId = Id<'textAnnotations'>;

export function useReaderQuery<Q extends FunctionReference<'query'>>(query: Q, ...args: OptionalRestArgsOrSkip<Q>) {
  return {data: useQuery(query, ...args), failed: false, retry: () => window.location.reload()};
}

export function useReaderStorage() {
  try { return window.sessionStorage; }
  catch { return null; }
}
