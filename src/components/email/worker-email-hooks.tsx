import {createContext, useContext, useEffect, useRef, useState, type ReactNode} from 'react';
import ServiceBoundary from '../auth/ServiceBoundary';
import {SocialContext} from '../social/worker-social-hooks';
import {linkedEmail, personalEmail, type Read, type Session, type Writes} from './worker-email';

export {api} from './worker-email';

type Props = {children: ReactNode};
type Scope = {session: Session; token?: never} | {token: string; session?: never};
type View = Awaited<ReturnType<typeof linkedEmail>>;
type Binding = Scope & {
  state: View | undefined;
  write: <K extends keyof Writes>(action: K, input: Writes[K]) => Promise<View>;
};
const Context = createContext<Binding | null>(null);

function Preferences({children, session, token}: Props & Scope) {
  const [state, setState] = useState<View | undefined>();
  const [failed, setFailed] = useState(false);
  const active = useRef<AbortController | null>(null);
  const writing = useRef(false);
  useEffect(() => {
    async function refresh() {
      if (document.hidden || active.current) return;
      const current = active.current = new AbortController();
      const signal = AbortSignal.any([current.signal, AbortSignal.timeout(15_000)]);
      try {
        const row = session ? await personalEmail(session, 'getMine', {}, signal)
          : await linkedEmail('getByToken', {token:token!}, signal);
        if (!current.signal.aborted) setState(row);
      } catch {
        if (!current.signal.aborted) setFailed(true);
      } finally {
        if (active.current === current) active.current = null;
      }
    }
    void refresh();
    const timer = setInterval(refresh, 30_000);
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('online', refresh);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('online', refresh);
      active.current?.abort();
      active.current = null;
    };
  }, [session, token]);

  async function write<K extends keyof Writes>(action: K, input: Writes[K]) {
    if (writing.current || !state) throw Error('UNAVAILABLE');
    writing.current = true;
    // A delayed read on the same page must never erase a confirmed change.
    active.current?.abort();
    const current = active.current = new AbortController();
    const signal = AbortSignal.any([current.signal, AbortSignal.timeout(15_000)]);
    try {
      let row: View;
      if (session && action === 'updateMine' && !('token' in input)) {
        row = await personalEmail(session, action, input, signal);
      } else if (token && action !== 'updateMine' && 'token' in input && token === input.token) {
        row = await linkedEmail(action, input, signal);
      } else throw Error('INVALID_SCOPE');
      signal.throwIfAborted();
      setState(row);
      return row;
    } finally {
      if (active.current === current) active.current = null;
      writing.current = false;
    }
  }
  if (failed) throw Error('EMAIL_UNAVAILABLE');
  const binding: Binding = session ? {session,state,write} : {token,state,write};
  return <Context.Provider value={binding}>{children}</Context.Provider>;
}

export function EmailLink({children, token}: Props & {token: string}) {
  return <ServiceBoundary><Preferences token={token}>{children}</Preferences></ServiceBoundary>;
}

// WorkerSocialProvider keys the whole subtree by Clerk session and unmounts
// it on close, including when the same user signs back in.
export function EmailAccount({children}: Props) {
  const session = useContext(SocialContext)?.session;
  if (!session) return null;
  return <ServiceBoundary><Preferences session={session}>{children}</Preferences></ServiceBoundary>;
}

export function useQuery(name: Read, input: {token?: string}) {
  const binding = useContext(Context);
  if (!binding || (name === 'getMine' ? !binding.session : !input.token || input.token !== binding.token)) {
    throw Error('INVALID_SCOPE');
  }
  return binding.state;
}
export function useMutation<K extends keyof Writes>(name: K) {
  const binding = useContext(Context);
  if (!binding) throw Error('INVALID_SCOPE');
  return (input: Writes[K]) => binding.write(name, input);
}
