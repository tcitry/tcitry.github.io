import {useAuth, useClerk} from '@clerk/react';
import {useCallback, useLayoutEffect, useState, type ComponentProps, type ReactNode} from 'react';
import SocialSession, {WorkerSocialProvider} from '../social/worker-social-session';
import {WorkerReaderProvider} from '../reader/worker-reader-hooks';
import {createClerkWorkerSession} from './worker-session';
import {openClerkSignIn} from './clerk-signin';
import AuthSyncRetry from './AuthSyncRetry';
import {AuthLoading} from './SignInPanel';

export {SocialAuthGate, ServiceBoundary} from '../social/worker-social-session';

type Session = ReturnType<typeof createClerkWorkerSession>;
type Clerk = Parameters<typeof createClerkWorkerSession>[0];
type Children = {children: ReactNode; quiet?: boolean};

// The launcher, comments and sidebar can be separate React roots. Keep one
// session per signed-in browser identity, with no reuse after Clerk closes it.
const sessions = new Map<string, {session: Session; users: number}>();
function acquire(clerk: Clerk, identity: string) {
  if (JSON.stringify([clerk.user?.id, clerk.session?.id]) !== identity) throw Error('UNAUTHENTICATED');
  let entry = sessions.get(identity);
  if (!entry) {
    const session = createClerkWorkerSession(clerk);
    sessions.set(identity, entry = {session, users: 0});
    session.onClose(() => {
      if (sessions.get(identity)?.session === session) sessions.delete(identity);
    });
  }
  const shared = entry;
  shared.users++;
  return {session: shared.session, release: () => { if (!--shared.users) shared.session.close(); }};
}

function Services({children, identity, quiet, retry}: Children & {identity: string | null; retry: () => void}) {
  const clerk = useClerk();
  const [session, setSession] = useState<Session | null>();
  const [failed, setFailed] = useState(false);
  useLayoutEffect(() => {
    if (!identity) { setSession(null); return; }
    try {
      const binding = acquire(clerk, identity);
      const unsubscribe = binding.session.onClose(() => setFailed(true));
      setSession(binding.session);
      return () => { unsubscribe(); binding.release(); };
    } catch { setFailed(true); }
  }, [clerk, identity]);
  if (failed || session?.signal.aborted) return quiet ? null : <AuthSyncRetry onRetry={retry} />;
  if (session === undefined) return null;
  return <WorkerSocialProvider session={session}>
    <WorkerReaderProvider session={session} onSignIn={() => openClerkSignIn(clerk)} onRetry={retry}>
      {children}
    </WorkerReaderProvider>
  </WorkerSocialProvider>;
}

export function WorkerServices({children, quiet}: Children) {
  const {isLoaded, isSignedIn, userId, sessionId} = useAuth();
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt(n => n + 1), []);
  if (!isLoaded) return quiet ? null : <AuthLoading label="正在连接…" />;
  const identity = isSignedIn ? JSON.stringify([userId, sessionId]) : null;
  return <Services key={JSON.stringify([identity, attempt])} identity={identity} quiet={quiet} retry={retry}>
    {children}
  </Services>;
}

export function LauncherSession({children}: Children) {
  return <WorkerServices quiet>{children}</WorkerServices>;
}

export default function SessionBoundary({children, ...props}: ComponentProps<typeof SocialSession>) {
  return <SocialSession {...props}><WorkerServices>{children}</WorkerServices></SocialSession>;
}
