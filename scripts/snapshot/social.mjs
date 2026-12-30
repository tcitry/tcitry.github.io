import { isDeepStrictEqual as equal } from 'node:util';
import { notificationQuery, notificationView } from '../../worker/lib/notifications.ts';

function verify(condition, code) {
  if (!condition) throw Error('SOCIAL_AUDIT_' + code);
}

const byCreated = (a,b) => a.createdAt - b.createdAt || byInsertion(a,b);
const byInsertion = (a,b) => a._creationTime - b._creationTime || (a._id < b._id ? -1 : Number(a._id !== b._id));

// Match the original visibility checks independently of the SQL projection.
// Exercise both role assignments for every recipient. Never recover or grant
// an administrator identity from a notification, nickname or message.
function target({comments,consultationThreads,consultationMessages}, n, admin) {
  if (n.kind === 'new_comment' || n.kind === 'comment_reply') {
    const c = comments.get(n.commentId);
    if (!c || c.deletedAt !== undefined) return null;
    const ref = {kind:'comment',pathname:c.pathname,commentId:c._id};
    if (n.kind === 'new_comment') return admin ? {...ref,threaded:Boolean(c.parentId)} : null;
    const parent = comments.get(c.parentId);
    return parent && parent.owner === n.recipient && parent.pathname === c.pathname ? ref : null;
  }
  const t = consultationThreads.get(n.threadId);
  const m = consultationMessages.get(n.messageId);
  if (!t || !m || m.threadId !== t._id) return null;
  const allowed = n.kind === 'consultation_reply'
    ? m.sender === 'author' && n.recipient === t.owner : admin && m.sender === 'member';
  return allowed ? {kind:'consultation',threadId:t._id,messageId:m._id,title:t.title} : null;
}

function group(rows,key) {
  const map = new Map();
  for (const row of rows) {
    if (!map.has(row[key])) map.set(row[key],[]);
    map.get(row[key]).push(row);
  }
  return map;
}

// Only aggregate evidence leaves the isolated verifier. The ordinary restore
// already compares all raw columns, including original IDs and creation times.
// Here we independently rederive what readers and inboxes can actually see.
export async function verifySocial(db, snapshot) {
  const source = Object.fromEntries(['comments','commentStats','commentLikes','articleLikes',
    'consultationThreads','consultationMessages','notifications'].map(name=>[name,new Map()]));
  for (const {key,body} of snapshot.entries) {
    const [origin,name,id] = JSON.parse(key);
    if (origin !== 'root' || !Object.hasOwn(source,name)) continue;
    const item = JSON.parse(body);
    verify(item._id === id && !source[name].has(id),'DUPLICATE');
    source[name].set(id,item);
  }
  const paths = group(source.comments.values(),'pathname');
  const totals = group(source.commentStats.values(),'pathname');
  const likes = group(source.articleLikes.values(),'pathname');
  const replies = group(source.commentLikes.values(),'commentId');
  const summary = { articles:0,visible:0,deleted:0,imported:0,replyEdges:0,articleLikes:source.articleLikes.size,
    commentLikes:source.commentLikes.size,missingStats:0,missingLikeCounters:0,threads:0,messages:source.consultationMessages.size,
    notifications:source.notifications.size,recipientRoleChecks:0 };
  for (const path of new Set([...paths.keys(),...totals.keys(),...likes.keys()])) {
    const comments = paths.get(path) ?? [];
    const visible = comments.filter(c=>c.deletedAt===undefined).length;
    const hearts = likes.get(path)?.length ?? 0;
    const stats = totals.get(path);
    if (stats) verify(stats.length===1 && stats[0].commentCount===visible && stats[0].likeCount===hearts,'SOURCE_STATS');
    else summary.missingStats++;
    const row = await db.prepare(`SELECT
      (SELECT count(*) FROM comments WHERE pathname=? AND deleted_at IS NULL) AS visible,
      (SELECT count(*) FROM article_likes WHERE pathname=?) AS likes,
      (SELECT comment_count FROM comment_stats WHERE pathname=?) AS recorded,
      (SELECT like_count FROM comment_stats WHERE pathname=?) AS recorded_likes`).bind(path,path,path,path).first();
    verify(row.visible===visible && row.likes===hearts && row.recorded===(stats?visible:null)
      && row.recorded_likes===(stats?hearts:null),'ARTICLE_TOTALS');
    summary.articles++;
    summary.visible += visible;
    summary.deleted += comments.length-visible;
    for (const c of comments) {
      const count = replies.get(c._id)?.length ?? 0;
      if (c.deletedAt===undefined) {
        if (c.likeCount===undefined) {
          summary.missingLikeCounters++;
          verify(!count,'MISSING_LIKE_COUNTER');
        } else verify(c.likeCount===count,'SOURCE_LIKES');
      }
      const saved = await db.prepare(`SELECT id,pathname,parent_id,owner,external_id,import_source,deleted_at,like_count,
        (SELECT count(*) FROM comment_likes l WHERE l.comment_id=c.id) AS likes FROM comments c WHERE id=?`).bind(c._id).first();
      verify(saved && saved.pathname===path && saved.owner===c.owner && saved.parent_id===(c.parentId??null)
        && saved.external_id===(c.externalId??null) && saved.import_source===(c.importSource??null)
        && saved.deleted_at===(c.deletedAt??null) && saved.like_count===(c.likeCount??null) && saved.likes===count,'COMMENT');
      if (c.importSource) summary.imported++;
      if (c.parentId) {
        verify(source.comments.get(c.parentId)?.pathname===path,'PARENT');
        summary.replyEdges++;
      }
    }
  }
  const messages = group(source.consultationMessages.values(),'threadId');
  for (const thread of source.consultationThreads.values()) {
    const rows = messages.get(thread._id) ?? [];
    const last = rows.sort(byCreated).at(-1);
    const actual = await db.prepare(`SELECT status,owner,updated_at,
      (SELECT count(*) FROM consultation_messages m WHERE m.thread_id=t.id) AS messages,
      (SELECT m.id FROM consultation_messages m WHERE m.thread_id=t.id
        ORDER BY created_at DESC,creation_time DESC,id DESC LIMIT 1) AS last_id
      FROM consultation_threads t WHERE t.id=?`).bind(thread._id).first();
    verify(actual && actual.owner===thread.owner && actual.status===thread.status && actual.updated_at===thread.updatedAt &&
      actual.messages===rows.length && actual.last_id===(last?._id??null),'THREAD');
    verify(rows.every(m=>m.sender!=='member' || m.senderIdentity===thread.owner),'SENDER');
    messages.delete(thread._id);
    summary.threads++;
  }
  verify(!messages.size,'THREAD_MISSING');
  for (const [owner,rows] of group(source.notifications.values(),'recipient')) {
    const sorted = rows.sort(byCreated).reverse();
    const unread = rows.filter(n=>n.readAt===undefined).sort(byInsertion).slice(0,100);
    for (const admin of [0,1]) {
      const expected = sorted.map(n=>({_id:n._id,kind:n.kind,createdAt:n.createdAt,readAt:n.readAt??null,
        target:target(source,n,admin)}));
      const actual = [];
      let after = [];
      for (;;) {
        const {results} = await db.prepare(notificationQuery('list',!!after.length))
          .bind(owner,admin,...after,50).all();
        actual.push(...results.map(notificationView));
        verify(actual.length<=expected.length,'EXTRA_NOTIFICATION');
        if (results.length<50) break;
        const n=results.at(-1);
        after = [n.created_at,n.creation_time,n.id];
      }
      const row = await db.prepare(notificationQuery('unread')).bind(owner,admin).first();
      verify(equal(actual,expected),'NOTIFICATION');
      verify(row.count===unread.filter(n=>target(source,n,admin)).length,'UNREAD');
      summary.recipientRoleChecks++;
    }
  }
  return summary;
}
