// No Worker imports: the isolated restore audit runs these exact projections
// against a recovered copy. Never project a target until its current resource,
// relationship and recipient have been checked in the same read.
export type NotificationRow = {
  id: string; creation_time: number; created_at: number; read_at: number | null;
  kind: 'comment_reply' | 'new_comment' | 'consultation_reply' | 'consultation_message';
  pathname: string | null; comment_id: string | null; threaded: number | null;
  thread_id: string | null; message_id: string | null; title: string | null;
};

// Parameters: authenticated owner, current author flag, optional list boundary
// (created_at, creation_time, id), then the list limit. The original unread
// badge filters the first 100 unread rows by creation order, including stale
// targets in that window. A read timestamp of zero is still a read.
export function notificationQuery(mode: 'list' | 'unread', paged = false) {
  const boundary = paged ? 'AND (created_at,creation_time,id)<(?,?,?)' : '';
  const window = mode === 'unread'
    ? 'AND read_at IS NULL ORDER BY creation_time,id LIMIT 100'
    : boundary + ' ORDER BY created_at DESC,creation_time DESC,id DESC LIMIT ?';
  const select = mode === 'unread'
    ? 'count(*) AS count'
    : `n.id,n.kind,n.created_at,n.creation_time,n.read_at,
        c.id AS comment_id,c.pathname,(c.parent_id IS NOT NULL) AS threaded,
        t.id AS thread_id,t.title,CASE WHEN t.id IS NOT NULL THEN m.id END AS message_id`;
  const filter = mode === 'unread'
    ? 'WHERE c.id IS NOT NULL OR t.id IS NOT NULL'
    : 'ORDER BY n.created_at DESC,n.creation_time DESC,n.id DESC';
  return `WITH viewer(recipient,author) AS (VALUES(?,?)),
    inbox AS (
      SELECT * FROM notifications WHERE recipient=(SELECT recipient FROM viewer) ${window}
    )
    SELECT ${select}
    FROM inbox n
    LEFT JOIN comments c ON c.id=n.comment_id AND c.deleted_at IS NULL AND (
      (n.kind='new_comment' AND (SELECT author FROM viewer)=1) OR
      (n.kind='comment_reply' AND EXISTS (
        SELECT 1 FROM comments p WHERE p.id=c.parent_id AND p.pathname=c.pathname AND p.owner=n.recipient
      ))
    )
    LEFT JOIN consultation_messages m ON m.id=n.message_id AND m.thread_id=n.thread_id
    LEFT JOIN consultation_threads t ON t.id=m.thread_id AND (
      (n.kind='consultation_reply' AND m.sender='author' AND t.owner=n.recipient) OR
      (n.kind='consultation_message' AND m.sender='member' AND m.sender_identity=t.owner
        AND (SELECT author FROM viewer)=1)
    )
    ${filter}`;
}

export function notificationView(row: NotificationRow) {
  const target = row.comment_id && row.pathname
    ? { kind:'comment', pathname:row.pathname, commentId:row.comment_id,
        ...(row.kind === 'new_comment' ? { threaded: Boolean(row.threaded) } : {}) }
    : row.thread_id && row.message_id && row.title !== null
      ? { kind:'consultation', threadId:row.thread_id, messageId:row.message_id, title:row.title }
      : null;
  return { _id:row.id, kind:row.kind, createdAt:row.created_at, readAt:row.read_at, target };
}
