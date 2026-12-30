import type { BrowserClerk } from '@clerk/react';
import { socialOperations, socialStatus } from '../../lib/social-operations';
import type { AttachmentPurpose } from '../comments/attachment-shared';

// Instance lifetime = one Clerk user + session. Do not reuse after a switch.
// Kept separate from the live client until the isolated login tests pass.
type Session = { userId: string; sessionId: string };
type SessionProvider = {
  current: () => Session | null;
  getToken: (options: { skipCache: boolean }) => Promise<string | null>;
};
type AccountRead = 'membership' | 'consultation-role';
type AttachmentOperation =
  | { method: 'POST'; file: Blob; requestId: string }
  | { method: 'GET' | 'DELETE'; imageId: string };
const readerActions = ['getReadingMark', 'setReadingMark', 'clearReadingMark', 'listReadingMarks',
  'listPageTextAnnotations', 'listTextAnnotations', 'createTextAnnotation', 'deleteTextAnnotation'] as const;

async function socialError(response: Response): Promise<never> {
  const data: unknown = await response.json().catch(() => null);
  if (data && typeof data === 'object' && 'code' in data && typeof data.code === 'string' &&
      Object.hasOwn(socialStatus, data.code) && socialStatus[data.code as keyof typeof socialStatus] === response.status) {
    throw Error(data.code);
  }
  throw Error('UNAVAILABLE');
}

export async function publicSocial<T>(action: string, input: unknown, signal: AbortSignal): Promise<T> {
  if (action !== 'comments.getSummary') throw Error('UNKNOWN_VIEW');
  const response = await fetch('/api/v1/social/comments.getSummary', {
    method:'POST', mode:'same-origin', body:JSON.stringify(input), signal,
    headers:{ 'content-type':'application/json', accept:'application/json' },
    referrerPolicy:'strict-origin', cache:'no-store', credentials:'omit', redirect:'error',
  });
  if (!response.ok) return socialError(response);
  const data = await response.json();
  signal.throwIfAborted();
  if (!data || !Number.isSafeInteger(data.commentCount) || !Number.isSafeInteger(data.likeCount) ||
      data.commentCount < 0 || data.likeCount < 0 || Object.keys(data).length !== 2) throw Error('UNAVAILABLE');
  return data;
}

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

  // Only the named operations below can choose an endpoint. Serialize a write
  // once so a token refresh retries the same request ID and the same body.
  async function request(path: string, signal: AbortSignal, body?: string, events = false, image?: AttachmentOperation) {
    const method = image?.method ?? (body === undefined ? 'GET' : 'POST');
    const headers: Record<string, string> = {
      accept: events ? 'text/event-stream' : image?.method === 'GET' ? 'image/*' : 'application/json',
    };
    if (image?.method === 'POST') {
      headers['content-type'] = image.file.type;
      headers['x-request-id'] = image.requestId;
    } else if (body !== undefined) headers['content-type'] = 'application/json';
    for (const skipCache of [false, true]) {
      checkSession();
      signal.throwIfAborted();
      let token: string | null;
      try {
        token = await provider.getToken({ skipCache });
      } catch {
        signal.throwIfAborted();
        close();
        // Provider exceptions may contain private request details.
        throw Error('UNAUTHENTICATED');
      }
      checkSession();
      signal.throwIfAborted();
      if (!token) {
        close();
        throw Error('UNAUTHENTICATED');
      }
      const response = await fetcher(path, {
        method, body: image?.method === 'POST' ? image.file : body, signal, mode: 'same-origin',
        headers: { ...headers, authorization: 'Bearer ' + token },
        // Writes must include Origin. Never forward the page path or query.
        referrerPolicy: method === 'GET' ? 'no-referrer' : 'strict-origin',
        cache: 'no-store', credentials: 'omit', redirect: 'error',
      }).catch(() => {
        signal.throwIfAborted();
        throw Error('UNAVAILABLE');
      });
      try {
        checkSession();
        signal.throwIfAborted();
      } catch (error) {
        void response.body?.cancel().catch(() => {});
        throw error;
      }
      if (response.status === 401 && !skipCache) {
        await response.body?.cancel();
        continue;
      }
      if (!response.ok && response.status !== 401 && path.startsWith('/api/v1/social/')) {
        return socialError(response);
      }
      if (!response.ok && path.startsWith('/api/v1/assistant/') && (response.status === 404 || response.status === 409)) {
        const result = await response.json().catch(() => null);
        checkSession();
        signal.throwIfAborted();
        if (response.status === 404 && result?.code === 'NOT_FOUND') throw Error('NOT_FOUND');
        if (response.status === 409 && (result?.code === 'BUSY' || result?.code === 'REQUEST_CONFLICT')) throw Error(result.code);
        throw Error('UNAVAILABLE');
      }
      if (response.status === 401 || response.status === 403) {
        void response.body?.cancel().catch(() => {});
        // Resource-specific attachment denial doesn't invalidate other views.
        if (!image || response.status === 401) close();
        throw Error(response.status === 401 ? 'UNAUTHENTICATED' : 'FORBIDDEN');
      }
      const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
      if (!response.ok || (image?.method !== 'GET' && mime !== headers.accept)) {
        void response.body?.cancel().catch(() => {});
        if (image && response.status === 413) throw Error('FILE_TOO_LARGE');
        if (image && response.status === 415) throw Error('INVALID_INPUT');
        if (response.status === 429) throw Error('RATE_LIMITED');
        if (response.status === 409) throw Error('REQUEST_CONFLICT');
        if (response.status === 400) throw Error('INVALID_INPUT');
        throw Error('UNAVAILABLE');
      }
      return response;
    }
    throw Error('UNAUTHENTICATED');
  }
  async function json(path: string, signal: AbortSignal, body?: string): Promise<unknown> {
    const response = await request(path, signal, body);
    const data: unknown = await response.json().catch(() => {
      signal.throwIfAborted();
      throw Error('UNAVAILABLE');
    });
    checkSession();
    signal.throwIfAborted();
    return data;
  }
  async function read(view: AccountRead, signal?: AbortSignal) {
    if (view !== 'membership' && view !== 'consultation-role') throw Error('UNKNOWN_VIEW');
    return json('/api/v1/me/' + view, signal ? AbortSignal.any([controller.signal,signal]) : controller.signal);
  }
  // The caller supplies an ID and purpose, never a URL. Check the session
  // again after consuming all bytes, including late responses after logout.
  async function attachment<T>(purpose: AttachmentPurpose, operation: AttachmentOperation,
    signal: AbortSignal, consume: (response: Response) => Promise<T>) {
    if (purpose !== 'comment' && purpose !== 'consultation') throw Error('INVALID_INPUT');
    const image = {...operation};
    let path = '/api/v1/attachments/' + purpose;
    if (image.method === 'POST') {
      if (!(image.file instanceof Blob) || typeof image.requestId !== 'string' ||
          !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(image.requestId)) {
        throw Error('INVALID_INPUT');
      }
    } else {
      if ((image.method !== 'GET' && image.method !== 'DELETE') || typeof image.imageId !== 'string' ||
          !/^[a-zA-Z0-9_-]{1,256}$/.test(image.imageId)) throw Error('INVALID_INPUT');
      path += '/' + image.imageId;
    }
    const combined = AbortSignal.any([controller.signal, signal]);
    const response = await request(path, combined, undefined, false, image);
    const value = await consume(response);
    checkSession();
    combined.throwIfAborted();
    return value;
  }
  async function bookmark(operation: 'get' | 'set' | 'list', args: object, signal: AbortSignal) {
    if (operation !== 'get' && operation !== 'set' && operation !== 'list') throw Error('UNKNOWN_VIEW');
    return json('/api/v1/bookmarks/' + operation, AbortSignal.any([controller.signal, signal]), JSON.stringify(args));
  }
  async function bookmarkEvents(signal: AbortSignal) {
    const combined = AbortSignal.any([controller.signal, signal]);
    const response = await request('/api/v1/bookmarks/events', combined, undefined, true);
    if (!response.body) throw Error('UNAVAILABLE');
    return response.body;
  }
  async function reader(operation: typeof readerActions[number], args: object, signal: AbortSignal) {
    if (!readerActions.includes(operation)) throw Error('UNKNOWN_VIEW');
    return json('/api/v1/reader/' + operation, AbortSignal.any([controller.signal, signal]), JSON.stringify(args));
  }
  async function readerEvents(signal: AbortSignal, pathname?: string) {
    const combined = AbortSignal.any([controller.signal, signal]);
    const body = pathname === undefined ? undefined : JSON.stringify({ pathname });
    const response = await request('/api/v1/reader/events', combined, body, true);
    if (!response.body) throw Error('UNAVAILABLE');
    return response.body;
  }
  // A tab may restore a selection after reload, but must not persist either
  // Clerk identifier or a token. This digest is only a local equality key.
  async function readerDraftScope() {
    checkSession();
    const input = new TextEncoder().encode(JSON.stringify(['reader-draft-v1', userId, sessionId]));
    const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', input));
    checkSession();
    return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  }
  async function social<T>(action: string, input: unknown, signal: AbortSignal): Promise<T> {
    if (typeof action !== 'string' || !Object.hasOwn(socialOperations, action)) throw Error('UNKNOWN_VIEW');
    return await json('/api/v1/social/' + action, AbortSignal.any([controller.signal, signal]), JSON.stringify(input)) as T;
  }
  async function socialEvents(signal: AbortSignal, pathname?: string) {
    const combined = AbortSignal.any([controller.signal, signal]);
    const response = await request('/api/v1/social/events', combined,
      pathname === undefined ? undefined : JSON.stringify({ pathname }), true);
    if (!response.body) throw Error('UNAVAILABLE');
    return response;
  }
  async function email(action: 'getMine' | 'updateMine', input: unknown, signal: AbortSignal) {
    if (action !== 'getMine' && action !== 'updateMine') throw Error('UNKNOWN_VIEW');
    return json('/api/v1/email/' + action, AbortSignal.any([controller.signal, signal]), JSON.stringify(input));
  }
  async function assistant(action: string, input: object, signal: AbortSignal) {
    if (!['createConversation','getConversation','listConversations','listThreadMessages',
        'sendMessage','cancel','deleteConversation'].includes(action)) throw Error('UNKNOWN_VIEW');
    return json('/api/v1/assistant/' + action, AbortSignal.any([controller.signal, signal]), JSON.stringify(input));
  }
  return { read, bookmark, bookmarkEvents, reader, readerEvents, readerDraftScope, attachment, social, socialEvents, email, assistant,
    close, onClose, signal: controller.signal };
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
