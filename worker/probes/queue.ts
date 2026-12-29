import { consumeOutbox, dispatchOutbox, type OutboxMessage } from '../lib/outbox';

interface ProbeEnv {
  APP_ENV: string;
  QUEUE_PROBE: string;
  TASKS_NAME: string;
  DLQ_NAME: string;
  DB: D1Database;
  TASKS: Queue<OutboxMessage>;
  DLQ: Queue<OutboxMessage>;
}

const fixtures = new Map([
  ['00000000-0000-4000-8000-000000000001', 'duplicate'],
  ['00000000-0000-4000-8000-000000000002', 'retry'],
  ['00000000-0000-4000-8000-000000000003', 'poison'],
]);

// Require a separately provisioned, time-limited database marker. Neither the
// normal dev DB nor a copy of the application's outbox is a valid probe target.
async function armed(env: ProbeEnv) {
  if (env.APP_ENV !== 'dev' || env.QUEUE_PROBE !== 'synthetic-v1' || !env.DB || !env.TASKS || !env.DLQ
    || env.TASKS === env.DLQ || !env.TASKS_NAME || !env.DLQ_NAME || env.TASKS_NAME === env.DLQ_NAME) return false;
  const at = Date.now();
  const permit = await env.DB.prepare(`SELECT 1 AS allowed FROM queue_probe p
    JOIN backend_environment b ON b.id=p.id
    WHERE p.id=1 AND b.stage='dev' AND p.marker=? AND p.expires_at>? AND p.expires_at<=?`)
    .bind(env.QUEUE_PROBE, at, at + 3_600_000).first();
  if (!permit) return false;
  const rows = await env.DB.prepare(`SELECT id, resource_id AS name,
    (kind='queue-probe' AND event_key='probe:'||resource_id AND revision='1'
    AND generation=0 AND not_before=0) AS valid FROM outbox LIMIT 4`).all<{
      id: string; name: string; valid: number;
    }>();
  return rows.results.length === fixtures.size &&
    rows.results.every(row => row.valid === 1 && fixtures.get(row.id) === row.name);
}

function log(db: D1Database, event: string, attempt: number) {
  return db.prepare('INSERT INTO queue_probe_log(event,attempt) VALUES (?,?)').bind(event, attempt);
}

async function processMessage(env: ProbeEnv, deadLetter: boolean, message: Message<OutboxMessage>) {
  const { body, attempts } = message;
  const name = body && fixtures.get(body.id);
  if (!name || Object.keys(body).length !== 2 || body.generation !== 0 ||
      !Number.isSafeInteger(attempts) || attempts < 1) return false;

  if (deadLetter) {
    // This Worker never sends to DLQ. Only accept the poison message after
    // the primary consumer has observed an actual platform retry.
    if (name !== 'poison') return false;
    const [record] = await env.DB.batch([
      env.DB.prepare(`INSERT INTO queue_probe_log(event,attempt)
        SELECT 'dlq-arrived', ? FROM outbox WHERE id=? AND status IN ('queued','dead')
        AND EXISTS (SELECT 1 FROM queue_probe_log WHERE event='poison-arrived' AND attempt>=2)`)
        .bind(attempts, body.id),
      env.DB.prepare(`UPDATE outbox SET status='dead', next_at=NULL, updated_at=?
        WHERE id=? AND status='queued' AND EXISTS (SELECT 1 FROM queue_probe_log WHERE event='dlq-arrived')`)
        .bind(Date.now(), body.id),
    ]);
    return record.meta.changes === 1;
  }

  await log(env.DB, `${name}-arrived`, attempts).run();
  // Force a native Queue retry before acquiring a delivery lease. For poison
  // exhaust the primary queue's retry budget and let the broker forward it.
  if (name === 'poison' || (name === 'retry' && attempts === 1)) return false;
  const outcome = await consumeOutbox(env.DB, body, async job => {
    if (job.kind !== 'queue-probe' || job.resourceId !== name) return 'unknown';
    await log(env.DB, `${name}-applied`, attempts).run();
    return 'accepted';
  }, { enabled: true });
  return outcome === 'accepted' || outcome === 'ignored';
}

export default {
  fetch() {
    return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } });
  },

  async scheduled(_controller, env) {
    if (!await armed(env)) return;
    await dispatchOutbox(env.DB, {
      async send(body) {
        const name = fixtures.get(body.id);
        if (!name || body.generation !== 0) throw new Error('INVALID_PROBE_EVENT');
        if (name === 'duplicate') {
          await env.TASKS.sendBatch([{ body }, { body }]);
        } else {
          await env.TASKS.send(body);
        }
      },
    }, { enabled: true, limit: fixtures.size });
  },

  async queue(batch, env) {
    if ((batch.queue !== env.TASKS_NAME && batch.queue !== env.DLQ_NAME) || !await armed(env)) {
      batch.retryAll();
      return;
    }
    for (const message of batch.messages) {
      if (await processMessage(env, batch.queue === env.DLQ_NAME, message)) message.ack();
      else message.retry({ delaySeconds: 1 });
    }
  },
} satisfies ExportedHandler<ProbeEnv, OutboxMessage>;
