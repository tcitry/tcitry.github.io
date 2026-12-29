import { prepareRateLimit, type RateLimitName } from './rate-limits';
import { prepareOutbox, type OutboxEvent } from './outbox';
import type { Principal } from './identity';

interface Operation {
  action: string;
  requestId: string;
  // Fixed-order validated arguments, excluding server-generated values.
  args: readonly (string | number | boolean | null)[];
  limiter: RateLimitName;
}

interface Writes {
  statements: D1PreparedStatement[];
  events: OutboxEvent[];
}

async function hash(args: Operation['args']) {
  for (const arg of args) {
    if (arg !== null && typeof arg !== 'string' && typeof arg !== 'boolean' &&
        (typeof arg !== 'number' || !Number.isFinite(arg))) throw Error('INVALID_OPERATION');
  }
  const bytes = new TextEncoder().encode(JSON.stringify(args));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

// The caller authenticates, validates input and checks resource access, including
// on retries. The builder must only prepare SQL. No remote calls or side effects.
export async function commitOperation(db: D1Database, user: Principal, operation: Operation,
  build: (id: string, now: number) => Writes) {
  const { owner } = user;
  const { action, requestId, limiter, args } = operation;
  if (!/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(action) ||
      !/^[a-zA-Z0-9_-]{16,100}$/.test(requestId)) throw Error('INVALID_OPERATION');
  const fingerprint = await hash(args);
  const id = crypto.randomUUID();
  const now = Date.now();
  if (!owner || !Number.isSafeInteger(user.expiresAt) || user.expiresAt <= now) throw Error('UNAUTHENTICATED');
  const { statements, events } = build(id, now);
  if (!statements.length) throw Error('INVALID_OPERATION');
  const keys = [owner, action, requestId];
  try {
    await db.batch([
      db.prepare('INSERT INTO operation_receipts (owner,action,request_id,fingerprint,result_id,created_at) VALUES (?,?,?,?,?,?)')
        .bind(...keys, fingerprint, id, now),
      prepareRateLimit(db, { name: limiter, owner, operationId: action + ':' + requestId, now }),
      ...statements,
      ...events.map(event => prepareOutbox(db, event, now)),
    ]);
    return { id, replay: false };
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes('OPERATION_REPLAY')) throw error;
    const receipt = await db.withSession('first-primary').prepare(
      'SELECT fingerprint, result_id FROM operation_receipts WHERE owner = ? AND action = ? AND request_id = ?'
    ).bind(...keys).first<{ fingerprint:string; result_id:string }>();
    if (!receipt || receipt.fingerprint !== fingerprint) throw Error('REQUEST_CONFLICT');
    return { id: receipt.result_id, replay: true };
  }
}
