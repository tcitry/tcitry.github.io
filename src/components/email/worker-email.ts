import type {createWorkerSession} from '../auth/worker-session';

type Flags = 'enabled' | 'commentReply' | 'likes' | 'newComment' | 'newsletter';
type View = Record<Flags | 'emailDisabled' | 'isAdmin' | 'commentReplyDeliveryEnabled', boolean> &
  {cachedEmail: string | null};
export type Session = ReturnType<typeof createWorkerSession>;
export type Read = 'getByToken' | 'getMine';
export type Writes = {
  updateByToken: Partial<Record<Flags, boolean>> & {token: string};
  unsubscribeByToken: {token: string; category?: Exclude<Flags, 'enabled'>; all?: boolean};
  updateMine: Partial<Record<Flags, boolean>>;
};
export const api = {emailPreferences:{
  getMine:'getMine', updateMine:'updateMine', getByToken:'getByToken',
  updateByToken:'updateByToken', unsubscribeByToken:'unsubscribeByToken',
}} as const;

const fields = ['enabled','commentReply','likes','newComment','newsletter','emailDisabled','isAdmin','commentReplyDeliveryEnabled'];
function view(data: unknown) {
  const row = data as Record<string,unknown>;
  if (!row || typeof row !== 'object' || Object.keys(row).length !== fields.length+1 ||
      fields.some(key => typeof row[key] !== 'boolean') ||
      !(row.cachedEmail === null || typeof row.cachedEmail === 'string')) throw Error('INVALID_RESPONSE');
  return row as View;
}

// Token pages never send cookies or use a signed-in user's authorization.
export async function linkedEmail(action: 'getByToken' | 'updateByToken' | 'unsubscribeByToken',
  input: {token: string}, signal: AbortSignal) {
  if (action !== 'getByToken' && action !== 'updateByToken' && action !== 'unsubscribeByToken') throw Error('UNKNOWN_VIEW');
  const response = await fetch('/api/v1/email/' + action, {
    method:'POST', headers:{'content-type':'application/json', accept:'application/json'},
    mode:'same-origin', credentials:'omit', referrerPolicy:'strict-origin', redirect:'error', cache:'no-store',
    body:JSON.stringify(input), signal,
  }).catch(() => {throw Error('UNAVAILABLE');});
  if (!response.ok || response.headers.get('content-type')?.split(';')[0] !== 'application/json') {
    void response.body?.cancel().catch(() => {});
    throw Error('UNAVAILABLE');
  }
  const data: unknown = await response.json().catch(() => {throw Error('INVALID_RESPONSE');});
  signal.throwIfAborted();
  if (data === null && action === 'getByToken') return null;
  return view(data);
}

export async function personalEmail(session: Session, action: 'getMine' | 'updateMine',
  input: Writes['updateMine'], signal: AbortSignal) {
  return view(await session.email(action, input, signal));
}
