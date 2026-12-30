import {validPath} from '../reader/worker-bookmarks';

export const api = {
  comments: {
    getSummary: 'comments.getSummary', getMyLike: 'comments.getMyLike', list: 'comments.list',
    listMine: 'comments.listMine', listAdmin: 'comments.listAdmin', listLikedArticles: 'comments.listLikedArticles',
    add: 'comments.add', remove: 'comments.remove', setLike: 'comments.setLike',
    setCommentLike: 'comments.setCommentLike', syncMyAuthorImage: 'comments.syncMyAuthorImage',
  },
  articleLikes: {listAdmin: 'articleLikes.listAdmin'},
  consultations: {
    listThreads: 'consultations.listThreads', listInbox: 'consultations.listInbox',
    getThread: 'consultations.getThread', listMessages: 'consultations.listMessages',
    start: 'consultations.start', send: 'consultations.send', reply: 'consultations.reply', close: 'consultations.close',
  },
  notifications: {
    list: 'notifications.list', hasUnread: 'notifications.hasUnread', unreadCount: 'notifications.unreadCount',
    markRead: 'notifications.markRead',
  },
  membership: {getConsultationRole: 'membership.getConsultationRole', getMyMembership: 'membership.getMyMembership'},
} as const;

type Image = {id: string; contentType: string; size: number};
type Thread = {_id: string; title: string; status: 'waiting' | 'replied' | 'closed'; updatedAt: number};
type Reply = {id: string; authorName: string; deleted: boolean};
type Article = {pathname: string};
type Like = Article & {title?: string; createdAt: number};
type Message = {content: string; requestId: string; imageIds?: string[]};
type ThreadId = {threadId: string};
type Notification = {
  _id: string; createdAt: number; readAt: number | null;
  kind: 'new_comment' | 'comment_reply' | 'consultation_message' | 'consultation_reply';
  target: null | (Article & {kind: 'comment'; commentId: string; threaded?: boolean})
    | (ThreadId & {kind: 'consultation'; title: string; messageId: string});
};
export type Queries = {
  'comments.getSummary': {commentCount: number; likeCount: number};
  'comments.getMyLike': boolean;
  'membership.getConsultationRole': {ready: boolean; isAdmin: boolean};
  'membership.getMyMembership': {configured: boolean; isPro: boolean};
  'notifications.hasUnread': boolean;
  'notifications.unreadCount': number;
  'consultations.getThread': Thread;
};
export type Lists = {
  'comments.list': Reply & {body: string; authorImageUrl?: string; createdAt: number; canDelete: boolean;
    likeCount: number; likedByMe: boolean; replyTo?: Reply; images: Image[]};
  'comments.listMine': Article & {_id: string; body: string; createdAt: number; imageCount: number; parentId?: string};
  'comments.listAdmin': Article & {id: string; authorName: string; isReply: boolean; createdAt: number;
    imageCount: number; summary: string};
  'comments.listLikedArticles': Like;
  'articleLikes.listAdmin': Like;
  'consultations.listThreads': Thread;
  'consultations.listInbox': Thread;
  'consultations.listMessages': {_id: string; sender: 'member' | 'author'; content: string; createdAt: number; images: Image[]};
  'notifications.list': Notification;
};
export type Writes = {
  'comments.add': Article & {body: string; imageIds?: string[]; articleTitle?: string; parentId?: string};
  'comments.setLike': Article & {liked: boolean; title?: string};
  'comments.setCommentLike': Article & {commentId: string; liked: boolean};
  'comments.remove': {id: string};
  'comments.syncMyAuthorImage': Record<string, never>;
  'consultations.start': Message & {title: string};
  'consultations.send': Message & ThreadId;
  'consultations.reply': Message & ThreadId;
  'consultations.close': ThreadId;
  'notifications.markRead': {id: string};
};
export type Result<K extends keyof Writes> = K extends 'consultations.start' | 'consultations.send'
  | 'consultations.reply' | 'comments.add' ? string : unknown;
export type Rows = Lists & Queries;
export type Args<K> = K extends 'comments.getSummary' | 'comments.getMyLike' | 'comments.list' ? Article :
  K extends 'consultations.getThread' | 'consultations.listMessages' ? ThreadId : Record<string, never>;

export function check(ok: unknown): asserts ok {
  if (!ok) throw Error('INVALID_RESPONSE');
}
export function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
export function id(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(value);
}
function count(value: unknown) {return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;}
function time(value: unknown) {return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 8.64e15;}
function path(value: unknown) {
  if (!validPath(value)) return false;
  try {decodeURIComponent(value); return true;} catch {return false;}
}
function images(value: unknown) {
  return Array.isArray(value) && value.length <= 4 && value.every(v => object(v) && id(v.id) &&
    typeof v.contentType === 'string' && /^image\/(jpeg|png|webp|gif)$/.test(v.contentType) && count(v.size));
}

// All links and attachment fetches are reconstructed locally from validated
// paths and IDs. Deleted comments never retain a body or images in the cache.
export function row<K extends keyof Rows>(name: K, value: unknown): Rows[K] {
  switch (name) {
    case 'comments.getSummary':
      check(object(value) && count(value.commentCount) && count(value.likeCount));
      return {commentCount: value.commentCount, likeCount: value.likeCount} as Rows[K];
    case 'comments.getMyLike': case 'notifications.hasUnread': check(typeof value === 'boolean'); break;
    case 'notifications.unreadCount': check(count(value)); break;
    case 'membership.getConsultationRole':
      check(object(value) && typeof value.ready === 'boolean' && typeof value.isAdmin === 'boolean'); break;
    case 'membership.getMyMembership':
      check(object(value) && typeof value.isPro === 'boolean' && typeof value.configured === 'boolean'); break;
    case 'consultations.listThreads': case 'consultations.listInbox': case 'consultations.getThread':
      check(object(value) && id(value._id) && typeof value.title === 'string' && time(value.updatedAt) &&
        (value.status === 'waiting' || value.status === 'replied' || value.status === 'closed')); break;
    case 'consultations.listMessages':
      check(object(value) && id(value._id) && time(value.createdAt) && typeof value.content === 'string' &&
        images(value.images) && (value.sender === 'member' || value.sender === 'author')); break;
    case 'notifications.list': {
      check(object(value) && id(value._id) && time(value.createdAt) && (value.readAt === null || time(value.readAt)));
      const target = value.target;
      const comment = value.kind === 'comment_reply' || value.kind === 'new_comment';
      check(comment || value.kind === 'consultation_message' || value.kind === 'consultation_reply');
      if (target !== null) {
        check(object(target));
        if (comment) check(target.kind === 'comment' && path(target.pathname) && id(target.commentId));
        else check(target.kind === 'consultation' && id(target.threadId) && id(target.messageId) && typeof target.title === 'string');
      }
      break;
    }
    case 'comments.list':
      check(object(value) && id(value.id) && time(value.createdAt) && typeof value.deleted === 'boolean' &&
        typeof value.authorName === 'string' && typeof value.body === 'string' && images(value.images));
      if (value.replyTo) check(object(value.replyTo) && id(value.replyTo.id) &&
        typeof value.replyTo.authorName === 'string' && typeof value.replyTo.deleted === 'boolean');
      if (value.deleted) check(!value.body && !value.authorImageUrl && Array.isArray(value.images) && !value.images.length);
      else check(count(value.likeCount) && typeof value.likedByMe === 'boolean' && typeof value.canDelete === 'boolean');
      break;
    case 'comments.listAdmin': case 'comments.listMine':
      check(object(value) && id(name === 'comments.listMine' ? value._id : value.id) && path(value.pathname) &&
        time(value.createdAt) && count(value.imageCount));
      if (name === 'comments.listMine') check(typeof value.body === 'string');
      else check(typeof value.authorName === 'string' && typeof value.isReply === 'boolean' && typeof value.summary === 'string');
      break;
    case 'articleLikes.listAdmin': case 'comments.listLikedArticles':
      check(object(value) && path(value.pathname) && time(value.createdAt)); break;
    default: throw Error('UNKNOWN_VIEW');
  }
  return value as Rows[K];
}
