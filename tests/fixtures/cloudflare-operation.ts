import { commitOperation } from '../../worker/lib/write-batch';
import { consumeOutbox, dispatchOutbox, type OutboxMessage } from '../../worker/lib/outbox';
import { requireConsultationReader, requireOwner } from '../../worker/lib/identity';

function expect(ok: unknown, reason: string): asserts ok {
  if (!ok) throw Error(reason);
}

async function rejected(run: () => unknown, expected: string) {
  try { await run(); }
  catch (e) {
    if (e instanceof Error && e.message.includes(expected)) return;
    throw e;
  }
  throw Error('Expected rejection: ' + expected);
}

// Imported only by the temporary workerd upgrade fixture. No network dispatch.
export async function exerciseOperation(db: D1Database) {
  const actor = { owner:'alice', sid:'sessionA', isAdmin:false, ready:true, expiresAt:Date.now() + 60_000, plan:'u:pro' };
  const author = { ...actor, owner:'author', isAdmin:true };
  requireOwner(actor, 'alice');
  requireConsultationReader(author, 'alice');
  await rejected(() => requireOwner(author, 'alice'), 'NOT_FOUND');
  await rejected(() => requireOwner(actor, 'bob'), 'NOT_FOUND');
  await rejected(() => requireConsultationReader(actor, 'bob'), 'NOT_FOUND');
  await rejected(() => requireConsultationReader({ ...author, expiresAt:0 }, 'bob'), 'UNAUTHENTICATED');
  await db.prepare(`INSERT INTO comments(id,creation_time,owner,pathname,author_name,body,created_at)
    VALUES ('p',0,'bob','/a/','B','parent',0)`).run();
  const post = (requestId: string, body: string, page = '/a/') =>
    commitOperation(db, actor, { action:'comment.reply', requestId, limiter:'commentWrites',
      args:[page, 'p', body] }, (id, now) => ({
      statements:[
        db.prepare(`INSERT INTO comments(id,creation_time,owner,pathname,author_name,body,created_at,parent_id)
          VALUES (?,?,'alice',?,'A',?,?,'p')`).bind(id, now, page, body, now),
        db.prepare(`INSERT INTO comment_stats VALUES (?,?,?,1,0)
          ON CONFLICT(pathname) DO UPDATE SET comment_count=comment_count+1`).bind(id, now, page),
        db.prepare(`INSERT INTO notifications(id,creation_time,recipient,kind,created_at,comment_id)
          VALUES (?,?,'bob','comment_reply',?,?)`).bind(id, now, now, id),
      ],
      events:[{ key:'reply:' + id, kind:'reply', resourceId:id }],
    }));
  const key = 'synthetic-request-A';
  const replies = await Promise.all([post(key,'one'), post(key,'one')]);
  expect(replies[0].id === replies[1].id && replies[0].replay !== replies[1].replay, 'replay');
  await rejected(() => post(key, 'different'), 'REQUEST_CONFLICT');
  await rejected(() => post('synthetic-request-B','two','/other/'), 'Comment parent unavailable');
  // Trigger the last statement's conflict to prove prior business SQL also rolls back.
  await rejected(() => commitOperation(db, actor,
    { action:'comment.reply', requestId:'synthetic-request-C', limiter:'commentWrites', args:['fail'] },
    () => ({
      statements:[db.prepare("UPDATE comment_stats SET comment_count=99 WHERE pathname='/a/'"),
        db.prepare("DELETE FROM notifications WHERE recipient='bob'")],
      events:[{ key:'reply:' + replies[0].id, kind:'different', resourceId:'conflict' }],
    })), 'OUTBOX_KEY_CONFLICT');
  for (const table of ['operation_receipts','rate_limit_charges','notifications','outbox']) {
    expect(await db.prepare('SELECT count(*) AS n FROM ' + table).first('n') === 1, table);
  }
  expect(await db.prepare('SELECT count(*) AS n FROM comments').first('n') === 2, 'comments');
  expect(await db.prepare('SELECT comment_count FROM comment_stats').first('comment_count') === 1, 'stats');
  expect(await db.prepare('SELECT value FROM rate_limits').first('value') === 2, 'quota');
  const sent: OutboxMessage[] = [];
  let calls = 0;
  let clock = Date.now();
  const options = { enabled:true, now:() => clock };
  const failed = await dispatchOutbox(db, { async send() { throw Error('offline'); } }, options);
  expect(failed.failed === 1, 'retry after queue unavailable');
  clock += 20_000;
  const queue = { async send(message: OutboxMessage) { sent.push(message); } };
  await dispatchOutbox(db, queue, options);
  expect(sent.length === 1, 'queue wakeup');
  const consume = () => consumeOutbox(db, sent[0], async () => { calls++; return 'accepted'; }, options);
  await Promise.all([consume(), consume()]);
  expect(calls === 1, 'duplicate delivery');
  expect(await db.prepare('SELECT status FROM outbox').first('status') === 'accepted', 'status');
}
