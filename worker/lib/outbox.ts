// A Queue message is a wake-up hint. D1 controls which generation may run.
// Do not include bodies, file URLs, email addresses or credentials in events.
export interface OutboxEvent {
  key: string;
  kind: string;
  resourceId: string;
  revision?: string;
  notBefore?: number;
}

export interface OutboxMessage {
  id: string;
  generation: number;
}

interface Options {
  enabled?: boolean;
  now?: () => number;
  kind?: 'comment-reply';
}

interface Job extends OutboxMessage {
  key: string;
  kind: string;
  resourceId: string;
  revision: string;
  deliveryAttempts: number;
}

type Delivery = 'accepted' | 'skipped' | 'retryable' | 'rejected' | 'unknown';

const ACK_TIMEOUT = 600_000;
const DELIVERY_LEASE = 120_000;
const MAX_DISPATCHES = 6;
const MAX_DELIVERIES = 5;
const backoff = (attempt: number) => 15_000 * 2 ** (attempt - 1);

function check(condition: boolean) {
  if (!condition) throw new Error('INVALID_OUTBOX_INPUT');
}

function reference(value: string) {
  return typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,180}$/.test(value);
}

function hasOnly(input: object, fields: string[]) {
  check(input != null && Object.keys(input).every(key => fields.includes(key)));
}

function timestamp(value: number) {
  check(Number.isSafeInteger(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER - ACK_TIMEOUT);
  return value;
}

function validateMessage(message: OutboxMessage) {
  check(message != null && typeof message.id === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(message.id)
    && Number.isSafeInteger(message.generation) && message.generation >= 0);
}

// Call from the business batch. No commit, network call or queue send here.
export function prepareOutbox(db: D1Database, event: OutboxEvent, now = Date.now()) {
  hasOnly(event, ['key', 'kind', 'resourceId', 'revision', 'notBefore']);
  const { key, kind, resourceId, revision = '1', notBefore = 0 } = event;
  check(reference(key) && reference(kind) && reference(resourceId) && reference(revision));
  const due = Math.max(timestamp(notBefore), timestamp(now));
  return db.prepare(`INSERT INTO outbox
    (id, event_key, kind, resource_id, revision, not_before, created_at, updated_at, next_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(event_key) DO NOTHING`)
    .bind(crypto.randomUUID(), key, kind, resourceId, revision, notBefore, now, now, due);
}

// A bounded Cron pass. If a producer crashes after claiming work, the same
// generation can be published again. A consumer can only acquire it once.
export async function dispatchOutbox(db: D1Database, queue: { send(message: OutboxMessage): Promise<unknown> },
  options: Options & { limit?: number } = {}) {
  const counts = { sent: 0, failed: 0, dead: 0, unknown: 0 };
  if (options.enabled !== true) return counts;
  const { now = Date.now, limit = 20 } = options;
  check(Number.isInteger(limit) && limit >= 1 && limit <= 20);
  const start = timestamp(now());
  const filter = options.kind === 'comment-reply' ? " AND kind='comment-reply'" : '';
  // A worker may have called an external provider before dying. Never reclaim
  // its delivery lease for a second call, even when the Queue retries.
  const expired = await db.prepare(`UPDATE outbox SET status='unknown', next_at=NULL, updated_at=?
    WHERE id IN (SELECT id FROM outbox WHERE status='inflight' AND next_at<=?${filter}
                 ORDER BY next_at, id LIMIT ?)`).bind(start, start, limit).run();
  counts.unknown = expired.meta.changes;

  const claimed = await db.prepare(`UPDATE outbox SET updated_at=?,
      status=CASE WHEN dispatch_attempts>=? THEN 'dead' ELSE 'queued' END,
      next_at=CASE WHEN dispatch_attempts>=? THEN NULL ELSE ? END,
      dispatch_attempts=min(dispatch_attempts+1, ?)
    WHERE id IN (SELECT id FROM outbox WHERE status IN ('ready','queued') AND next_at<=?${filter}
                 ORDER BY next_at, id LIMIT ?)
    RETURNING id, generation, status, dispatch_attempts AS attempts`)
    .bind(start, MAX_DISPATCHES, MAX_DISPATCHES, start + ACK_TIMEOUT, MAX_DISPATCHES, start, limit)
    .all<OutboxMessage & { status: 'dead' | 'queued'; attempts: number }>();
  for (const { id, generation, status, attempts } of claimed.results) {
    if (status === 'dead') {
      counts.dead++;
      continue;
    }
    try {
      await queue.send({ id, generation });
      counts.sent++;
    } catch {
      // The send could have succeeded remotely. Don't overwrite a faster
      // consumer or a later dispatch after the acknowledgement timeout.
      const at = timestamp(now());
      const dead = attempts >= MAX_DISPATCHES;
      const result = await db.prepare(`UPDATE outbox SET status=?, next_at=?, updated_at=?
        WHERE id=? AND generation=? AND status='queued' AND dispatch_attempts=?`)
        .bind(dead ? 'dead' : 'ready', dead ? null : at + backoff(attempts), at, id, generation, attempts).run();
      counts.failed++;
      if (dead) counts.dead += result.meta.changes;
    }
  }
  return counts;
}

export async function consumeOutbox(db: D1Database, message: OutboxMessage,
  deliver: (job: Readonly<Job>) => Promise<Delivery>, options: Options = {}) {
  if (options.enabled !== true) return 'paused';
  hasOnly(message, ['id', 'generation']);
  validateMessage(message);
  const now = options.now ?? Date.now;
  const start = timestamp(now());
  const until = start + DELIVERY_LEASE;
  const { id, generation } = message;
  const job = await db.prepare(`UPDATE outbox SET status='inflight', next_at=?, updated_at=?,
      delivery_attempts=delivery_attempts+1
    WHERE id=? AND generation=? AND status='queued'${options.kind === 'comment-reply' ? " AND kind='comment-reply'" : ''}
    RETURNING id, generation, event_key AS key, kind, resource_id AS resourceId, revision,
              delivery_attempts AS deliveryAttempts`).bind(until, start, id, generation).first<Job>();
  if (!job) return 'ignored';

  let outcome: Delivery;
  try {
    outcome = await deliver(Object.freeze(job));
  } catch {
    // Includes network timeouts after the provider may have accepted work.
    outcome = 'unknown';
  }
  const at = timestamp(now());
  let status: 'accepted' | 'skipped' | 'unknown' | 'ready' | 'dead' = 'unknown';
  if (at < until) {
    if (outcome === 'accepted' || outcome === 'skipped') status = outcome;
    if (outcome === 'rejected') status = 'dead';
    if (outcome === 'retryable') status = job.deliveryAttempts < MAX_DELIVERIES ? 'ready' : 'dead';
  }
  const retry = status === 'ready';
  const result = await db.prepare(`UPDATE outbox SET status=?, next_at=?, updated_at=?,
      generation=generation+?, dispatch_attempts=CASE WHEN ?=1 THEN 0 ELSE dispatch_attempts END
    WHERE id=? AND generation=? AND status='inflight' AND next_at=?`)
    .bind(status, retry ? at + backoff(job.deliveryAttempts) : null, at,
      Number(retry), Number(retry), id, generation, until).run();
  return result.meta.changes === 1 ? status : 'ignored';
}

interface Review extends OutboxMessage {
  action: 'confirm-accepted' | 'confirm-rejected' | 'replay';
  evidenceId: string;
}

interface Operator {
  actorId: string;
  canReviewOutbox: boolean;
  expiresAt: number;
}

// Internal maintenance only. The caller must authorize the operator and check
// evidence before constructing a review. Unknown outcomes need a separate
// reconciliation decision before any replay may be approved.
export async function reviewOutbox(db: D1Database, review: Review, operator: Operator, now = Date.now()) {
  timestamp(now);
  if (operator?.canReviewOutbox !== true || !reference(operator.actorId)
    || !Number.isSafeInteger(operator.expiresAt) || operator.expiresAt <= now) {
    throw new Error('OUTBOX_REVIEW_FORBIDDEN');
  }
  hasOnly(review, ['id', 'generation', 'action', 'evidenceId']);
  validateMessage(review);
  const { id, generation, action, evidenceId } = review;
  check(reference(evidenceId) && ['confirm-accepted', 'confirm-rejected', 'replay'].includes(action));
  const replay = action === 'replay';
  const before = replay ? 'dead' : 'unknown';
  const after = replay ? 'ready' : action === 'confirm-accepted' ? 'accepted' : 'dead';
  const where = 'WHERE id=? AND generation=? AND status=?';
  const result = await db.batch([
    db.prepare(`INSERT INTO outbox_reviews
      (event_id, generation, action, actor_id, evidence_id, reviewed_at, dispatch_attempts, delivery_attempts)
      SELECT id, generation, ?, ?, ?, ?, dispatch_attempts, delivery_attempts FROM outbox ${where}`)
      .bind(action, operator.actorId, evidenceId, now, id, generation, before),
    db.prepare(`UPDATE outbox SET status=?, updated_at=?, next_at=?,
      generation=generation+?, dispatch_attempts=CASE WHEN ?=1 THEN 0 ELSE dispatch_attempts END,
      delivery_attempts=CASE WHEN ?=1 THEN 0 ELSE delivery_attempts END ${where}`)
      .bind(after, now, replay ? now : null, Number(replay), Number(replay), Number(replay), id, generation, before),
  ]);
  return result[1].meta.changes === 1;
}
