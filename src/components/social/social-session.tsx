import type {ReactNode} from 'react';
import {useAuth} from '@clerk/react';
import {ConvexProviderWithClerk} from 'convex/react-clerk';
import useSessionConvexClient from '../auth/useSessionConvexClient';

export {default, ConvexAuthGate as SocialAuthGate, ServiceBoundary} from '../auth/ConvexSession';

export function LauncherSession({children}: {children: ReactNode}) {
  const client = useSessionConvexClient(import.meta.env.PUBLIC_CONVEX_URL ?? '');
  return <ConvexProviderWithClerk client={client} useAuth={useAuth}>{children}</ConvexProviderWithClerk>;
}
