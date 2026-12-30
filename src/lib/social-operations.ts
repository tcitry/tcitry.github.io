// Wire names are fixed. IDs, paths, titles, cursors and text only travel in
// a bounded JSON body. These routes are only installed by the isolated pilot.
export const socialOperations = {
  'comments.getSummary': 'public',
  'comments.getMyLike': 'read',
  'comments.list': 'read',
  'comments.listMine': 'read',
  'comments.listAdmin': 'read',
  'comments.listLikedArticles': 'read',
  'articleLikes.listAdmin': 'read',
  'comments.syncMyAuthorImage': 'write',
  'comments.setLike': 'write',
  'comments.setCommentLike': 'write',
  'comments.add': 'write',
  'comments.remove': 'write',
  'consultations.listThreads': 'read',
  'consultations.listInbox': 'read',
  'consultations.getThread': 'read',
  'consultations.listMessages': 'read',
  'consultations.start': 'write',
  'consultations.send': 'write',
  'consultations.reply': 'write',
  'consultations.close': 'write',
  'notifications.list': 'read',
  'notifications.hasUnread': 'read',
  'notifications.unreadCount': 'read',
  'notifications.markRead': 'write',
} as const;

export const socialStatus = {
  INVALID_INPUT: 400, INVALID_ATTACHMENT: 400, UNAUTHENTICATED: 401, FORBIDDEN: 403, NOT_FOUND: 404,
  USERNAME_UNAVAILABLE: 422, COUNTS_NOT_READY: 503, RATE_LIMITED: 429, REQUEST_CONFLICT: 409,
  UNAVAILABLE: 503, CLAIMS_UNAVAILABLE: 503, CONSULTATION_UNAVAILABLE: 503, PRO_REQUIRED: 403, THREAD_CLOSED: 409,
} as const;
