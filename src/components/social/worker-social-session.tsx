import {useCallback, useLayoutEffect, useState, useSyncExternalStore, type ReactNode} from 'react';
import ServiceBoundary from '../auth/ServiceBoundary';
import SignInPanel from '../auth/SignInPanel';
import {WorkerAttachmentProvider} from '../comments/worker-attachment-hooks';
import {createWorkerSocial, type Session} from './worker-social';
import {SocialContext, useSocialAuth} from './worker-social-hooks';

export {ServiceBoundary};

type Children = {children: ReactNode};
type Props = Children & {session: Session | null};
type Shared = {client: ReturnType<typeof createWorkerSocial>; mounts: number};
const shared = new WeakMap<Session, Shared>();
const keys = new WeakMap<Session, number>();
let sequence = 0;
const noop = () => {};

function Bound({session, children}: Props) {
  const [client, setClient] = useState<Shared['client']>();
  useLayoutEffect(() => {
    if (session?.signal.aborted) return;
    const binding = (session && shared.get(session)) ?? {client: createWorkerSocial(session), mounts: 0};
    if (session) shared.set(session, binding);
    binding.mounts++;
    setClient(binding.client);
    return () => {
      if (--binding.mounts) return;
      if (session) shared.delete(session);
      binding.client.close();
    };
  }, [session]);
  if (!client || session?.signal.aborted) return null;
  return <SocialContext.Provider value={{client, signedIn: !!session, session}}>
    {session ? <WorkerAttachmentProvider session={session}>{children}</WorkerAttachmentProvider> : children}
  </SocialContext.Provider>;
}

// Supply the same session as WorkerReaderProvider. The owner manages Clerk
// lifecycle. Never transfer cached rows, pending requests or drafts on switch.
export function WorkerSocialProvider(props: Props) {
  const {session} = props;
  const subscribe = useCallback((notify: () => void) => session?.onClose(notify) ?? noop, [session]);
  const closed = useSyncExternalStore(subscribe, () => session?.signal.aborted ?? false, () => false);
  if (closed) return null;
  if (session && !keys.has(session)) keys.set(session, ++sequence);
  return <Bound {...props} key={session ? keys.get(session) : 'anonymous'} />;
}

export function SocialAuthGate({children}: Children) {
  return useSocialAuth().isAuthenticated ? children :
    <SignInPanel title="登录后继续" description="使用同一个账户参与评论、保存对话和使用会员服务。" action />;
}

export function LauncherSession({children}: Children) {return children;}
export default function SocialSession({children, onErrorClose, shouldDismissFailure, onDismissFailure}: Children & {
  onErrorClose?: () => void; shouldDismissFailure?: () => boolean; onDismissFailure?: () => void;
}) {
  return <ServiceBoundary onClose={onErrorClose} shouldDismissFailure={shouldDismissFailure}
    onDismissFailure={onDismissFailure}>{children}</ServiceBoundary>;
}
