import type { Principal } from './identity';
import { listAttachmentImages } from './attachment-access';
import { fields, socialPage } from './social-page';
import { addComment, commentPath, picture, removeComment, setLike, summary, syncAvatar } from './comment-writes';

type Row = { id: string; created_at: number; creation_time: number };
type Comment = Row & {
  author_name: string; author_image_url: string | null; body: string; deleted_at: number | null;
  owned: number; like_count: number | null; liked: number; image_count: number;
  parent_id: string | null; parent_name: string | null; parent_deleted: number | null;
};
type Personal = Row & {
  pathname: string; parent_id: string | null; image_count: number; body: string;
  author_name: string; article_title: string | null;
};
type Article = Omit<Row, 'created_at'> & { pathname: string; title: string | null; created_at: number | null };

const tombstone = '已删除的评论';
const order = 'ORDER BY c.created_at DESC,c.creation_time DESC,c.id DESC LIMIT ?';
const boundary = 'AND (c.created_at,c.creation_time,c.id)<(?,?,?)';

function active(user: Principal | null): asserts user is Principal {
  if (!user || !user.owner?.trim() || !Number.isSafeInteger(user.expiresAt) || user.expiresAt <= Date.now()) {
    throw Error('UNAUTHENTICATED');
  }
}

function admin(user: Principal) {
  if (!user.ready || !user.isAdmin) throw Error('FORBIDDEN');
}

async function list(db: D1Database, user: Principal, input: unknown) {
  fields(input, ['pathname','paginationOpts']);
  const pathname = commentPath(input.pathname);
  const {limit, position, finish} = await socialPage(input.paginationOpts, [user.owner,'comments.list',pathname], 30);
  const {results} = await db.withSession('first-primary').prepare(`
    SELECT c.id,c.created_at,c.creation_time,c.author_name,c.body,c.author_image_url,c.deleted_at,c.like_count,
      c.owner=? AS owned, json_array_length(c.image_ids) AS image_count,
      l.id IS NOT NULL AS liked,p.id AS parent_id,p.author_name AS parent_name,p.deleted_at AS parent_deleted
    FROM comments c
    LEFT JOIN comments p ON p.id=c.parent_id AND p.pathname=c.pathname
    LEFT JOIN comment_likes l ON l.comment_id=c.id AND l.owner=?
    WHERE c.pathname=? ${position.length ? boundary : ''} ${order}`)
    .bind(user.owner, user.owner, pathname, ...position, limit+1).all<Comment>();
  const rows = results.slice(0, limit);
  const images = await Promise.all(rows.map(row =>
    row.deleted_at === null && row.image_count
      ? listAttachmentImages(db, user, {purpose:'comment', commentId:row.id}) : []));
  // A moderation action may have landed during attachment lookups.
  // Redact both the comment and any cross-page parent deleted meanwhile.
  let live: Set<string> | undefined;
  if (rows.some(row => row.deleted_at === null && row.image_count)) {
    const identifiers = rows.flatMap(row => row.parent_id ? [row.id,row.parent_id] : [row.id]);
    const latest = await db.withSession('first-primary').prepare(`SELECT id FROM comments
      WHERE pathname=? AND deleted_at IS NULL AND id IN (SELECT value FROM json_each(?))`)
      .bind(pathname, JSON.stringify(identifiers)).all<{id:string}>();
    live = new Set(latest.results.map(row => row.id));
  }
  const page = rows.map((row, index) => {
    const deleted = row.deleted_at !== null || live?.has(row.id) === false;
    const avatar = !deleted && picture(row.author_image_url);
    const parentDeleted = row.parent_deleted !== null || (!!row.parent_id && live?.has(row.parent_id) === false);
    return {
      id:row.id, authorName:deleted ? tombstone : row.author_name, body:deleted ? '' : row.body,
      createdAt:row.created_at, canDelete:!deleted && (Boolean(row.owned) || (user.ready && user.isAdmin)),
      deleted, likeCount:deleted ? 0 : row.like_count ?? 0, likedByMe:!deleted && Boolean(row.liked),
      images:deleted ? [] : images[index],
      ...(avatar ? {authorImageUrl:avatar} : {}),
      ...(row.parent_id ? {replyTo:{id:row.parent_id, authorName:parentDeleted ? tombstone : row.parent_name, deleted:parentDeleted}} : {}),
    };
  });
  const last = rows[limit-1];
  return finish(page, results.length > limit ? [last.created_at,last.creation_time,last.id] : null);
}

async function accounts(db: D1Database, user: Principal, action: string, input: unknown) {
  const all = action === 'comments.listAdmin';
  if (all) admin(user);
  fields(input, ['paginationOpts']);
  const {limit, position, finish} = await socialPage(input.paginationOpts, [user.owner,action]);
  const {results} = await db.withSession('first-primary').prepare(`
    SELECT id,created_at,creation_time,pathname,parent_id,author_name,article_title,body,
      coalesce(json_array_length(image_ids),0) AS image_count FROM comments c
    WHERE deleted_at IS NULL ${all ? '' : 'AND owner=?'} ${position.length ? boundary : ''} ${order}`)
    .bind(...(all ? [] : [user.owner]), ...position, limit+1).all<Personal>();
  const page = results.slice(0, limit).map(row => {
    const info = {pathname:row.pathname, createdAt:row.created_at, imageCount:row.image_count};
    return all
      ? {...info, id:row.id, articleTitle:row.article_title?.trim() || row.pathname, authorName:row.author_name.trim() || '读者',
         summary:Array.from(row.body).slice(0,280).join(''), isReply:row.parent_id !== null}
      : {...info, _id:row.id, body:row.body, ...(row.parent_id ? {parentId:row.parent_id} : {})};
  });
  const last = results[limit-1];
  return finish(page, results.length > limit ? [last.created_at,last.creation_time,last.id] : null);
}

async function likes(db: D1Database, user: Principal, action: string, input: unknown) {
  const all = action === 'articleLikes.listAdmin';
  if (all) admin(user);
  fields(input, ['paginationOpts']);
  const {limit, position, finish} = await socialPage(input.paginationOpts, [user.owner,action], 50, true);
  // Legacy rows lacking createdAt sort after the dated rows. A NULL row
  // comparison alone would skip these at the first page boundary.
  const args: (string | number)[] = all ? [] : [user.owner];
  let after = '';
  if (position.length) {
    const [at, created, id] = position;
    if (at === null) {
      after = 'AND created_at IS NULL AND (creation_time,id)<(?,?)';
      args.push(created,id);
    } else {
      after = 'AND (created_at IS NULL OR (created_at,creation_time,id)<(?,?,?))';
      args.push(at,created,id);
    }
  }
  const {results} = await db.withSession('first-primary').prepare(`
    SELECT id,created_at,creation_time,pathname,title FROM article_likes c
    WHERE ${all ? '1' : 'owner=?'} ${after} ${order}`)
    .bind(...args, limit+1).all<Article>();
  const page = results.slice(0, limit).map(row => ({
    pathname:row.pathname, title:all ? row.title?.trim() || row.pathname : row.title ?? row.pathname,
    createdAt:row.created_at ?? row.creation_time,
  }));
  const last = results[limit-1];
  return finish(page, results.length > limit ? [last.created_at,last.creation_time,last.id] : null);
}

async function signed(env: Env, user: Principal, action: string, input: unknown) {
  const db = env.DB;
  switch (action) {
    case 'comments.list': return list(db,user,input);
    case 'comments.listMine': case 'comments.listAdmin': return accounts(db,user,action,input);
    case 'comments.listLikedArticles': case 'articleLikes.listAdmin': return likes(db,user,action,input);
    case 'comments.getMyLike': {
      fields(input, ['pathname']);
      const row = await db.withSession('first-primary').prepare(
        'SELECT 1 FROM article_likes WHERE pathname=? AND owner=?')
        .bind(commentPath(input.pathname), user.owner).first();
      return Boolean(row);
    }
    case 'comments.add': return addComment(env,user,input);
    case 'comments.remove': return removeComment(db,user,input);
    case 'comments.syncMyAuthorImage': return syncAvatar(db,user,input);
    case 'comments.setLike': case 'comments.setCommentLike': return setLike(db,user,action,input);
    default: throw Error('INVALID_INPUT');
  }
}

export async function commentRequest(env: Env, user: Principal | null, action: string, input: unknown) {
  try {
    if (action === 'comments.getSummary') {
      fields(input, ['pathname']);
      return await summary(env.DB, commentPath(input.pathname));
    }
    active(user);
    const result = await signed(env, user, action, input);
    active(user);
    return result;
  } catch (error) {
    const code = error instanceof Error ? error.message : '';
    if (code.includes('RATE_LIMITED')) throw Error('RATE_LIMITED');
    if (code.includes('Comment parent unavailable')) throw Error('INVALID_INPUT');
    if (code.includes('NOT NULL constraint failed: comments.id')) throw Error('UNAUTHENTICATED');
    if (/CHECK constraint failed: (?:comment|like)_count >= 0/.test(code)) throw Error('COUNTS_NOT_READY');
    if (code.includes('NOT NULL constraint failed: comment_images.id')) throw Error('INVALID_ATTACHMENT');
    if (['INVALID_INPUT','INVALID_ATTACHMENT','NOT_FOUND','UNAUTHENTICATED','FORBIDDEN','USERNAME_UNAVAILABLE',
      'COUNTS_NOT_READY','REQUEST_CONFLICT'].includes(code)) throw error;
    // Never include raw D1 errors, bound parameters or object identifiers.
    throw Error('UNAVAILABLE');
  }
}
