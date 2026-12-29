import type {ReactNode} from 'react';
import {useAuth} from '@clerk/react';
import {usePaginatedQuery, type PaginatedQueryArgs, type PaginatedQueryReference} from 'convex/react';
import {ConvexProviderWithClerk} from 'convex/react-clerk';
import useSessionConvexClient from '../auth/useSessionConvexClient';

export {default as ReaderSignIn} from '../auth/SignInPanel';

export function useReaderList<Q extends PaginatedQueryReference>(
  query: Q, args: PaginatedQueryArgs<Q>, options: {initialNumItems: number},
) {
  return {...usePaginatedQuery(query, args, options), failed: false, retry: () => window.location.reload()};
}

function SessionClient({url, children}: {url: string; children: ReactNode}) {
  const client = useSessionConvexClient(url);
  return <ConvexProviderWithClerk client={client} useAuth={useAuth}>{children}</ConvexProviderWithClerk>;
}

export function ReaderSession({children, fallback = null}: {children: ReactNode; fallback?: ReactNode}) {
  const url = import.meta.env.PUBLIC_CONVEX_URL ?? '';
  const key = import.meta.env.PUBLIC_CLERK_PUBLISHABLE_KEY ?? '';
  if (!key || !url) return fallback;
  return <SessionBoundary url={url}>{children}</SessionBoundary>;
}

function SessionBoundary({url, children}: {url: string; children: ReactNode}) {
  const {userId, sessionId} = useAuth();
  return <SessionClient key={`${userId ?? 'anonymous'}:${sessionId ?? ''}`} url={url}>{children}</SessionClient>;
}
