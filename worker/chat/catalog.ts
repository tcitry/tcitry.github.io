export type Binding = {
  id: string;
  owner: string;
  threadId: string;
  title: string;
  updatedAt: number;
  expiresAt: number;
  version?: number;
  manifest?: string | null;
};

const bound = `FROM assistant_conversations c JOIN chat_directory d ON d.conversation_id=c.id
  WHERE c.id=? AND c.owner=? AND c.thread_id=? AND d.manifest IS ?`;
const live = bound + ' AND d.deleted_at IS NULL';
const deleted = bound + ' AND d.deleted_at IS NOT NULL';
const pending = deleted + ' AND d.purged_at IS NULL';

function keys(b: Binding) {
  return [b.id,b.owner,b.threadId,b.manifest ?? null];
}

// The delete trigger also clears the application projection. An ambiguous
// RPC outcome leaves a durable tombstone for the next scheduled sweep.
export async function revokeChat(db: D1Database, b: Binding) {
  const [, state] = await db.batch<{purged_at:number|null}>([
    db.prepare(`UPDATE chat_directory SET deleted_at=? WHERE conversation_id=(SELECT c.id ${live})`)
      .bind(Date.now(),...keys(b)),
    db.prepare('SELECT d.purged_at ' + deleted).bind(...keys(b)),
  ]);
  if (!state.results.length) throw Error('NOT_FOUND');
  return state.results[0].purged_at === null;
}

export async function acknowledgePurge(db: D1Database, b: Binding) {
  await db.prepare(`UPDATE chat_directory SET purged_at=? WHERE conversation_id=(SELECT c.id ${pending})`)
    .bind(Date.now(),...keys(b)).run();
}

export async function pendingPurges(env: Env) {
  const {results} = await env.DB.withSession('first-primary').prepare(`
    SELECT c.id,c.owner,c.thread_id AS threadId,c.title,c.updated_at AS updatedAt,d.version,d.manifest
    FROM chat_directory d JOIN assistant_conversations c ON c.id=d.conversation_id
    WHERE d.deleted_at IS NOT NULL AND d.purged_at IS NULL
      AND EXISTS (SELECT 1 FROM backend_environment WHERE id=1 AND stage=?)
    ORDER BY d.purge_attempt,d.deleted_at,d.conversation_id LIMIT 8`)
    .bind(env.APP_ENV).all<Omit<Binding,'expiresAt'>>();
  return results;
}

// Rotate failures behind other work so a bad binding cannot block the queue.
export async function beginPurgeAttempt(db: D1Database, b: Binding) {
  const result = await db.prepare(`UPDATE chat_directory SET purge_attempt=purge_attempt+1
    WHERE conversation_id=(SELECT c.id ${pending})`).bind(...keys(b)).run();
  return result.meta.changes===1;
}

export async function checkBinding(db: D1Database, {id, owner, threadId, manifest}: Binding, allowDeleted=false) {
  return !!await db.withSession('first-primary').prepare('SELECT 1 ' + (allowDeleted ? bound : live))
    .bind(id, owner, threadId, manifest ?? null).first();
}

// A single projection transaction is conditional on the same immutable
// binding and the last applied version. A stale event is a successful no-op.
export async function publishDirectory(db: D1Database, binding: Binding, version: number) {
  const {id, owner, threadId, title, updatedAt} = binding;
  if (!Number.isSafeInteger(version) || version < 1 || !Number.isSafeInteger(updatedAt) || updatedAt < 0)
    throw Error('INVALID_INPUT');
  const where = `(SELECT c.id ${live} AND d.version<?)`;
  const args = [id, owner, threadId, binding.manifest ?? null, version];
  await db.batch([
    db.prepare(`UPDATE assistant_conversations SET title=?, updated_at=max(updated_at,?) WHERE id=${where}`)
      .bind(title, updatedAt, ...args),
    db.prepare(`UPDATE chat_directory SET version=? WHERE conversation_id=${where}`)
      .bind(version, ...args),
  ]);
}

// Only the Agent submits a charge. D1 serializes the shared account bucket
// across conversations. If the Agent loses the acknowledgement, the same
// conversation/request pair can resume without spending another token.
export async function chargeQuestion(db: D1Database, binding: Binding, requestId: string) {
  const {id, owner, threadId} = binding;
  const operation = JSON.stringify([id, requestId]);
  try {
    const [, verified] = await db.batch([
      db.prepare(`INSERT INTO rate_limit_charges(name,owner,operation_id,ts)
        SELECT 'assistantQuestions',c.owner,?,? ${live}
          AND NOT EXISTS (SELECT 1 FROM rate_limit_charges
            WHERE name='assistantQuestions' AND owner=c.owner AND operation_id=?)`)
        .bind(operation, Date.now(), id, owner, threadId, binding.manifest ?? null, operation),
      db.prepare('SELECT 1 ' + live).bind(id, owner, threadId, binding.manifest ?? null),
    ]);
    if (!verified.results.length) throw Error('NOT_FOUND');
  } catch (error) {
    if (error instanceof Error && error.message.includes('RATE_LIMITED')) throw Error('RATE_LIMITED');
    throw error;
  }
}
