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
