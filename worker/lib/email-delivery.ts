import { emailCanSend } from './email-config';
import { openEmailToken } from './email-token';
import { buildReplyMail } from './email-template';
import { sendReplyMail, singleAddress } from './email-provider';

type Job = Readonly<{
  id:string; generation:number; key:string; kind:string; resourceId:string; revision:string; deliveryAttempts:number;
}>;
type Delivery = 'accepted' | 'skipped' | 'unknown' | 'retryable' | 'rejected';
type Target = {
  id:string; owner:string; address:string; sealed:string; pathname:string; author:string; body:string; thread:string;
};

const clock = "(CAST(strftime('%s','now') AS INTEGER)*1000 + CAST(substr(strftime('%f','now'),4,3) AS INTEGER))";
const windowMs = 10 * 60 * 1000;

// A reference to an imported notification is insufficient. Only the live
// write batch creates a receipt, reply, notification and event together.
// The preference revision prevents late sends even after a re-subscribe.
const source = `SELECT o.* FROM outbox o
  JOIN backend_environment b ON b.id=1 AND b.stage='production'
  JOIN email_runtime m ON m.id=1 AND m.mode='active'
  WHERE o.id=? AND o.generation=? AND o.delivery_attempts=? AND o.status='inflight'
    AND o.kind='comment-reply' AND o.resource_id=? AND o.event_key=? AND o.revision=?
    AND o.next_at>${clock}+15000`;

const target = `WITH RECURSIVE source AS (${source}),
  reply AS (
    SELECT c.id,c.pathname,c.parent_id,c.author_name AS author,c.body,n.recipient AS owner,
      p.cached_email AS address,p.unsubscribe_token AS sealed
    FROM source o
    JOIN notifications n ON n.id=o.resource_id AND n.kind='comment_reply' AND n.created_at=o.created_at
    JOIN comments c ON c.id=n.comment_id AND c.created_at=n.created_at AND c.deleted_at IS NULL
    JOIN comments a ON a.id=c.parent_id AND a.pathname=c.pathname AND a.deleted_at IS NULL
    JOIN identity_map i ON i.owner=n.recipient AND i.issuer=?
    JOIN email_preferences p ON p.owner=i.owner
    LEFT JOIN email_reply_versions v ON v.owner=p.owner
    WHERE o.revision='reply-v1:'||coalesce(v.revision,1)
      AND n.recipient=a.owner AND n.recipient<>c.owner AND c.import_source IS NULL
      AND p.enabled=1 AND p.comment_reply=1 AND p.email_disabled_at IS NULL AND p.cached_email IS NOT NULL
      AND EXISTS (SELECT 1 FROM operation_receipts r WHERE r.owner=c.owner AND r.action='comments.add'
         AND r.result_id=c.id AND r.created_at=c.created_at)
  ),
  ancestors(id,parent_id) AS (
    SELECT id,parent_id FROM reply UNION
    SELECT c.id,c.parent_id FROM comments c JOIN ancestors a ON c.id=a.parent_id
  ),
  target AS (
    SELECT r.*,a.id AS root,r.pathname||'#'||a.id AS thread FROM reply r JOIN ancestors a ON a.parent_id IS NULL
  )`;

// Pending submissions also reserve their thread while the provider is in
// flight. The successful-send clock only advances on delivery or queueing.
// UNION terminates even if a legacy parent chain contains a cycle.
const reserve = `${target},
  pending(id) AS (
    SELECT n.comment_id FROM email_send_log l JOIN notifications n ON n.id=l.notification_id
    WHERE l.recipient=(SELECT owner FROM target) AND l.status='pending' AND l.created_at>${clock}-${windowMs}
    UNION SELECT c.parent_id FROM comments c JOIN pending x ON x.id=c.id WHERE c.parent_id IS NOT NULL
  )
  INSERT INTO email_send_log(id,creation_time,notification_id,recipient,email,status,idempotency_key,created_at)
  SELECT ?,${clock},?,t.owner,t.address,'pending',?,${clock} FROM target t
  WHERE NOT EXISTS (SELECT 1 FROM pending WHERE id=t.root)
    AND NOT EXISTS (SELECT 1 FROM email_thread_throttle f WHERE f.recipient=t.owner AND f.thread_key=t.thread
      AND f.last_sent_at>${clock}-${windowMs})
  ON CONFLICT(notification_id) DO UPDATE SET status='pending',reason=NULL,created_at=excluded.created_at
    WHERE email_send_log.id=excluded.id AND email_send_log.idempotency_key=excluded.idempotency_key
      AND email_send_log.status='failed' AND email_send_log.reason='retryable' AND ?>0
      AND email_send_log.email=excluded.email AND email_send_log.recipient=excluded.recipient`;

const readTarget = target + ' SELECT id,owner,address,sealed,pathname,author,body,thread FROM target';

export async function deliverReply(env: Env, job: Job): Promise<Delivery> {
  if (!emailCanSend(env) || job.kind!=='comment-reply' || job.key!=='comment-reply:'+job.resourceId ||
      !/^reply-v1:\d+$/.test(job.revision)) return 'skipped';
  const db = env.DB;
  const args = [job.id,job.generation,job.deliveryAttempts,job.resourceId,job.key,job.revision];
  const params = [...args,env.CLERK_FRONTEND_API_URL];
  const logId = 'reply:' + job.id;
  const [claim,selection] = await db.batch<Target>([
    db.prepare(reserve).bind(...params,logId,job.resourceId,job.key,job.generation),
    db.prepare(readTarget).bind(...params),
  ]);
  const row = selection.results[0];
  if (!claim.meta.changes) {
    // Never modify historical logs, regardless of the old status or provider.
    await db.prepare(`WITH source AS (${source})
      INSERT INTO email_send_log(id,creation_time,notification_id,recipient,email,status,reason,created_at)
      SELECT ?,${clock},o.resource_id,coalesce(n.recipient,''),'','skipped',?,${clock}
      FROM source o LEFT JOIN notifications n ON n.id=o.resource_id WHERE 1
      ON CONFLICT(notification_id) DO UPDATE SET status='skipped', reason=excluded.reason
        WHERE email_send_log.id=excluded.id AND email_send_log.status='failed' AND email_send_log.reason='retryable'`)
      .bind(...args,logId,row ? 'throttled' : 'ineligible').run();
    return 'skipped';
  }

  const skip = async (reason:string) => {
    await db.prepare("UPDATE email_send_log SET status='skipped',reason=? WHERE id=? AND status='pending'")
      .bind(reason,logId).run();
    return 'skipped' as const;
  };
  if (!row || !singleAddress(row.address)) return skip('no_verified_email');
  let mail;
  try {
    const token = await openEmailToken(env,row.owner,row.sealed);
    mail = await buildReplyMail(row,token);
  } catch {
    return skip('invalid_target');
  }

  // Fetching public metadata and opening the envelope may take time. Verify
  // the entire target again immediately before the only external submission.
  const current = await db.withSession('first-primary').prepare(readTarget).bind(...params).first<Target>();
  if (!current || !emailCanSend(env) || Object.keys(row).some(k => current[k as keyof Target]!==row[k as keyof Target])) {
    return skip('target_changed');
  }
  const result = await sendReplyMail(env,mail);
  const accepted = result.status==='sent' || result.status==='queued';
  const disabled = result.status==='permanent_bounce' || result.status==='suppressed';
  const status = accepted ? result.status : result.status==='unknown' ? 'pending' : 'failed';
  const writes = [
    db.prepare(`UPDATE email_send_log SET status=?,reason=?,provider_message_id=?
      WHERE id=? AND status='pending'`)
      .bind(status,accepted ? null : result.status,'id' in result ? result.id : null,logId),
  ];
  if (accepted) {
    writes.push(db.prepare(`INSERT INTO email_thread_throttle(id,creation_time,recipient,thread_key,last_sent_at)
      VALUES(?,${clock},?,?,${clock}) ON CONFLICT(recipient,thread_key) DO UPDATE
      SET last_sent_at=max(last_sent_at,excluded.last_sent_at)`).bind(crypto.randomUUID(),row.owner,row.thread));
  } else if (disabled) {
    // A late bounce must never disable a replacement address.
    writes.push(db.prepare(`UPDATE email_preferences SET enabled=0,email_disabled_at=${clock},
      updated_at=max(updated_at+1,${clock}) WHERE owner=? AND email_disabled_at IS NULL
        AND cached_email=(SELECT email FROM email_send_log WHERE id=?)`).bind(row.owner,logId));
  }
  await db.batch(writes);
  // The provider accepted and classified a permanent recipient failure.
  // It is terminal and must never become eligible for automatic replay.
  if (result.status==='unknown' || result.status==='retryable' || result.status==='rejected') return result.status;
  return 'accepted';
}
