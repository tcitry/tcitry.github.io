const names = [
  'readerWrites', 'commentWrites', 'likes', 'commentAvatarSync', 'commentUploads',
  'consultationWrites', 'assistantQuestions', 'assistantThreads',
] as const;

export type RateLimitName = (typeof names)[number];

export interface RateLimitRequest {
  name: RateLimitName;
  /** Verified account identity, shared by all sessions. */
  owner: string;
  /** Stable for retries of this business operation, scoped to name and owner. */
  operationId: string;
  /** Trusted Worker time, injectable for deterministic tests. */
  now?: number;
}

export interface RateLimitSeed {
  name: RateLimitName;
  key: string;
  shard: number;
  value: number;
  ts: number;
}

function validKey(key: string): boolean {
  return typeof key === 'string' && key.trim().length > 0 && !key.includes('\0');
}

function validBucket(name: RateLimitName, owner: string, ts: number): boolean {
  return names.includes(name) && validKey(owner) && Number.isSafeInteger(ts) && ts >= 0;
}

/** Include in the same D1 batch as the guarded writes. Never run as a preflight. */
export function prepareRateLimit(
  db: D1Database,
  { name, owner, operationId, now = Date.now() }: RateLimitRequest,
): D1PreparedStatement {
  if (!validBucket(name, owner, now) || !validKey(operationId)) {
    throw new Error('RATE_LIMIT_INVALID');
  }
  return db.prepare(
    'INSERT INTO rate_limit_charges (name, owner, operation_id, ts) VALUES (?, ?, ?, ?)',
  ).bind(name, owner, operationId, now);
}

/** Import only. An exact retry is harmless. The SQL trigger rejects a changed balance or timestamp. */
export function prepareRateLimitSeed(
  db: D1Database,
  { name, key, shard, value, ts }: RateLimitSeed,
): D1PreparedStatement {
  if (!validBucket(name, key, ts) || shard !== 0 || !Number.isFinite(value) || value < 0) {
    throw new Error('RATE_LIMIT_SEED_INVALID');
  }
  return db.prepare(
    'INSERT INTO rate_limits (name, owner, value, ts) VALUES (?, ?, ?, ?) ON CONFLICT (name, owner) DO NOTHING',
  ).bind(name, key, value, ts);
}
