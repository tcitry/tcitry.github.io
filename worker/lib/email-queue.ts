import { consumeOutbox, dispatchOutbox, type OutboxMessage } from './outbox';
import { emailCanSend } from './email-config';
import { deliverReply } from './email-delivery';

type MailEnv = Env & { EMAIL_TARGET?:string };
const options = {enabled:true,kind:'comment-reply'} as const;

async function active(env:MailEnv) {
  if (env.APP_ENV!=='production' || env.EMAIL_TARGET!=='cloudflare' ||
      env.BACKEND_READS_ENABLED!=='true' || env.BACKEND_WRITES_ENABLED!=='true') return false;
  return !!await env.DB.withSession('first-primary').prepare(
    "SELECT 1 FROM backend_environment b JOIN email_runtime r ON b.id=r.id "+
    "WHERE b.id=1 AND b.stage='production' AND r.mode='active'").first();
}

export async function dispatchEmail(env:MailEnv) {
  if (!await active(env)) return;
  if (!emailCanSend(env)) {
    // Do not accumulate a backlog for the next activation. Never touch a
    // request that may already have crossed the provider boundary.
    await env.DB.prepare(`UPDATE outbox SET status='skipped',next_at=NULL,updated_at=?
      WHERE kind='comment-reply' AND status IN ('ready','queued')
      AND EXISTS(SELECT 1 FROM email_runtime WHERE id=1 AND mode='active')`)
      .bind(Date.now()).run();
    return;
  }
  await dispatchOutbox(env.DB,env.TASKS,options);
}

export async function consumeEmail(env:MailEnv,batch:MessageBatch<unknown>) {
  if (!await active(env)) { batch.retryAll(); return; }
  for (const message of batch.messages) {
    try {
      const body = message.body as OutboxMessage;
      const result = await consumeOutbox(env.DB,body,job=>deliverReply(env,job),options);
      if (result==='ignored') {
        // This Queue may also carry future non-mail jobs. Leave them to
        // their own handler instead of acknowledging an unrelated task.
        const row = await env.DB.withSession('first-primary').prepare('SELECT kind FROM outbox WHERE id=?')
          .bind(body.id).first<{kind:string}>();
        if (row?.kind!=='comment-reply') { message.retry(); continue; }
      }
      message.ack();
    } catch { message.retry(); }
  }
}
