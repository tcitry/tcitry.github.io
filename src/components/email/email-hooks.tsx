// Only the isolated build resolves this module to worker-email-hooks.
import type {ReactNode} from 'react';
import {ConvexProvider} from 'convex/react';
import useSessionConvexClient from '../auth/useSessionConvexClient';
import ServiceBoundary from '../auth/ServiceBoundary';

export {api} from '../../../convex/_generated/api';
export {useMutation, useQuery} from 'convex/react';

type Props = {children: ReactNode};

function AnonymousClient({url, children}: Props & {url: string}) {
  const client = useSessionConvexClient(url);
  return <ConvexProvider client={client}>{children}</ConvexProvider>;
}

// The email link authorizes exactly one set of preferences. Never load Clerk
// on this page or attach a signed-in visitor's identity to these requests.
export function EmailLink({children}: Props & {token: string}) {
  const url = import.meta.env.PUBLIC_CONVEX_URL;
  if (!url) return <p role="status">邮件通知设置暂时不可用。</p>;
  return <ServiceBoundary><AnonymousClient url={url}>{children}</AnonymousClient></ServiceBoundary>;
}

export function EmailAccount({children}: Props) {
  return children;
}
