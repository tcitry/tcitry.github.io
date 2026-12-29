import type { BrowserClerk } from '@clerk/react';

// Instance lifetime = one Clerk user + session. Do not reuse after a switch.
// Kept separate from the live client until the isolated login tests pass.
type Session = { userId: string; sessionId: string };
type SessionProvider = {
  current: () => Session | null;
  getToken: (options: { skipCache: boolean }) => Promise<string | null>;
};
type AccountRead = 'membership' | 'consultation-role';

export function createWorkerSession(provider: SessionProvider, fetcher: typeof fetch = fetch) {
  const initial = provider.current();
  if (!initial?.userId || !initial.sessionId) throw Error('UNAUTHENTICATED');
  const { userId, sessionId } = initial;
  const controller = new AbortController();
  const disposers = new Set<() => void>();
  function close() {
    if (controller.signal.aborted) return;
    controller.abort();
    for (const dispose of disposers) {
      try { dispose(); } catch { /* Clean every resource, even if one fails. */ }
    }
    disposers.clear();
  }
  function checkSession() {
    const current = provider.current();
    if (!current || current.userId !== userId || current.sessionId !== sessionId) close();
    controller.signal.throwIfAborted();
  }
  function onClose(dispose: () => void) {
    if (controller.signal.aborted) dispose();
    else disposers.add(dispose);
    return () => { disposers.delete(dispose); };
  }

  async function read(view: AccountRead): Promise<unknown> {
    if (view !== 'membership' && view !== 'consultation-role') throw Error('UNKNOWN_VIEW');
    for (const skipCache of [false, true]) {
      checkSession();
      let token: string | null;
      try {
        token = await provider.getToken({ skipCache });
      } catch {
        controller.signal.throwIfAborted();
        close();
        // Provider exceptions may contain private request details.
        throw Error('UNAUTHENTICATED');
      }
      checkSession();
      if (!token) {
        close();
        throw Error('UNAUTHENTICATED');
      }
      const response = await fetcher('/api/v1/me/' + view, {
        headers: { authorization: 'Bearer ' + token }, signal: controller.signal,
        cache: 'no-store', referrerPolicy: 'no-referrer', credentials: 'omit', redirect: 'error',
      });
      checkSession();
      if (response.status === 401 && !skipCache) {
        await response.body?.cancel();
        continue;
      }
      if (response.status === 401 || response.status === 403) {
        close();
        throw Error(response.status === 401 ? 'UNAUTHENTICATED' : 'FORBIDDEN');
      }
      if (!response.ok || !response.headers.get('content-type')?.startsWith('application/json')) {
        throw Error('UNAVAILABLE');
      }
      const data: unknown = await response.json();
      checkSession();
      return data;
    }
    throw Error('UNAUTHENTICATED');
  }
  return { read, close, onClose, signal: controller.signal };
}

type ClerkClient = Pick<BrowserClerk, 'session' | 'user' | 'addListener'>;

// Call after Clerk loads and close on unmount. A new login needs a new client,
// even when the user switches back to an earlier session before a read settles.
export function createClerkWorkerSession(clerk: ClerkClient, fetcher: typeof fetch = fetch) {
  const session = clerk.session;
  if (session?.status !== 'active' || !session.id || !session.user?.id) throw Error('UNAUTHENTICATED');
  const initial = { userId: session.user.id, sessionId: session.id };
  function matches({ session, user }: Partial<Pick<ClerkClient, 'session' | 'user'>>) {
    return session?.status === 'active' && session.id === initial.sessionId &&
      session.user?.id === initial.userId && user?.id === initial.userId;
  }
  const client = createWorkerSession({
    current: () => matches(clerk) ? initial : null,
    // useAuth().getToken can switch to another session while awaiting Clerk.
    getToken: options => session.getToken(options),
  }, fetcher);
  try {
    const unsubscribe = clerk.addListener(resources => {
      if (!matches(resources)) client.close();
    });
    // Clerk can synchronously notify us before addListener returns.
    client.onClose(unsubscribe);
    if (client.signal.aborted || !matches(clerk)) throw Error('UNAUTHENTICATED');
    return client;
  } catch {
    client.close();
    throw Error('UNAUTHENTICATED');
  }
}
