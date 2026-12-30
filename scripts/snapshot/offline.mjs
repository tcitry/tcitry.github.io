import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { migrations, restoreApplication } from './restore.mjs';
import { stageSnapshot } from './stage.mjs';

// Local, memory-only SQL validation. Never attach a database file or enable
// network bindings. The staging and application stores must be independent.
function memoryBinding(sql) {
  sql.exec('PRAGMA temp_store=MEMORY; PRAGMA foreign_keys=ON');
  return {
    prepare(query) {
      const stmt = sql.prepare(query);
      function bind(...values) {
        return {
          run: () => ({ meta: stmt.run(...values) }),
          all: () => ({ results: stmt.all(...values) }),
          first: () => stmt.get(...values) ?? null,
        };
      }
      return { ...bind(), bind };
    },
    async batch(statements) {
      sql.exec('BEGIN');
      try {
        const result = statements.map(s => s.run());
        sql.exec('COMMIT');
        return result;
      } catch (error) {
        sql.exec('ROLLBACK');
        throw error;
      }
    },
  };
}

export async function offlineCheck(snapshot, objects = []) {
  const staging = new DatabaseSync(':memory:');
  const target = new DatabaseSync(':memory:');
  try {
    const db = memoryBinding(staging);
    const app = memoryBinding(target);
    await stageSnapshot(db, snapshot);
    const checked = await stageSnapshot(db, snapshot, { verifyOnly: true });
    for (const migration of migrations) {
      target.exec(readFileSync(new URL('../../migrations/' + migration, import.meta.url), 'utf8'));
    }
    target.exec("INSERT INTO backend_environment VALUES(1,'dev')");
    await restoreApplication(app, snapshot, { objects });
    const result = await restoreApplication(app, snapshot, { objects, verifyOnly: true });
    return { staged: checked.entries, ...result, outbox: target.prepare('SELECT count(*) AS n FROM outbox').get().n };
  } finally {
    target.close();
    staging.close();
  }
}
