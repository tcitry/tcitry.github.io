import {RateLimiter} from "@convex-dev/rate-limiter";
import {paginationOptsValidator, paginationResultValidator} from "convex/server";
import {ConvexError, v} from "convex/values";
import {components} from "./_generated/api";
import {mutation, query, type MutationCtx, type QueryCtx} from "./_generated/server";
import {accountPagination, canonicalPathname, commentAuthorImageUrl, commentAuthorName, invalid, isCommentModerator, requireCommentIdentity, requireCommentModerator} from "./commentShared";
import {bindImages, deleteImages, imageResult, readCommentImages} from "./commentImages";
import {ensureEmailPreferences} from "./emailPreferences";
import {notifyCommentCreated} from "./notifications";
import {requireAdmissionOpen, requireSourceReadsOpen} from "./writeBarrier";

const rateLimiter = new RateLimiter(components.rateLimiter, {
  commentWrites: {kind: "token bucket", rate: 6, period: 60_000, capacity: 3},
  likes: {kind: "token bucket", rate: 30, period: 60_000, capacity: 10},
  commentAvatarSync: {kind: "token bucket", rate: 2, period: 60_000, capacity: 1},
});
const AUTHOR_IMAGE_SYNC_BATCH = 100;

async function readStats(ctx: QueryCtx | MutationCtx, pathname: string) {
  const stats = await ctx.db.query("commentStats").withIndex("by_pathname", q => q.eq("pathname", pathname)).unique();
  if (stats) return {id: stats._id, commentCount: stats.commentCount, likeCount: stats.likeCount};
  // Existing articles are initialized exactly, without an unbounded scan or a
  // silently truncated public total. Subsequent writes maintain one stats row.
  const comments = await ctx.db.query("comments").withIndex("by_pathname_and_createdAt", q => q.eq("pathname", pathname)).take(501);
  const likes = await ctx.db.query("articleLikes").withIndex("by_pathname_and_owner", q => q.eq("pathname", pathname)).take(501);
  if (comments.length > 500 || likes.length > 500) throw new ConvexError({code: "COUNTS_NOT_READY", message: "评论总数暂时无法读取，请稍后重试。"});
  return {id: null, commentCount: comments.filter(row => row.deletedAt === undefined).length, likeCount: likes.length};
}

async function updateStats(ctx: MutationCtx, pathname: string, stats: Awaited<ReturnType<typeof readStats>>, commentDelta: number, likeDelta: number) {
  const value = {commentCount: stats.commentCount + commentDelta, likeCount: stats.likeCount + likeDelta};
  if (value.commentCount < 0 || value.likeCount < 0) throw new ConvexError({code: "COUNTS_NOT_READY", message: "评论统计暂时不可用。"});
  if (stats.id) await ctx.db.patch("commentStats", stats.id, value);
  else await ctx.db.insert("commentStats", {pathname, ...value});
}

export const getSummary = query({
  args: {pathname: v.string()}, returns: v.object({commentCount: v.number(), likeCount: v.number()}),
  handler: async (ctx, args) => {
    const {commentCount, likeCount} = await readStats(ctx, canonicalPathname(args.pathname));
    return {commentCount, likeCount};
  },
});

export const getMyLike = query({
  args: {pathname: v.string()}, returns: v.boolean(),
  handler: async (ctx, args) => {
    requireSourceReadsOpen();
    const {tokenIdentifier: owner} = await requireCommentIdentity(ctx);
    const pathname = canonicalPathname(args.pathname);
    return Boolean(await ctx.db.query("articleLikes").withIndex("by_pathname_and_owner", q => q.eq("pathname", pathname).eq("owner", owner)).unique());
  },
});

export const setLike = mutation({
  args: {pathname: v.string(), liked: v.boolean(), title: v.optional(v.string())}, returns: v.boolean(),
  handler: async (ctx, args) => {
    await requireAdmissionOpen(ctx);
    const {tokenIdentifier: owner} = await requireCommentIdentity(ctx);
    const pathname = canonicalPathname(args.pathname);
    const title = args.title?.trim();
    if (title !== undefined && (!title || title.length > 160 || /[\u0000-\u001f\u007f]/u.test(title))) invalid("文章标题须为 1–160 个字符。");
    const existing = await ctx.db.query("articleLikes").withIndex("by_pathname_and_owner", q => q.eq("pathname", pathname).eq("owner", owner)).unique();
    if (Boolean(existing) === args.liked) return args.liked;
    await rateLimiter.limit(ctx, "likes", {key: owner, throws: true});
    const stats = await readStats(ctx, pathname);
    if (existing) await ctx.db.delete("articleLikes", existing._id);
    else await ctx.db.insert("articleLikes", {pathname, owner, title, createdAt: Date.now()});
    await updateStats(ctx, pathname, stats, 0, args.liked ? 1 : -1);
    return args.liked;
  },
});

export const listLikedArticles = query({
  args: {paginationOpts: paginationOptsValidator},
  returns: paginationResultValidator(v.object({pathname: v.string(), title: v.string(), createdAt: v.number()})),
  handler: async (ctx, args) => {
    requireSourceReadsOpen();
    const {tokenIdentifier: owner} = await requireCommentIdentity(ctx);
    accountPagination(args.paginationOpts);
    const result = await ctx.db.query("articleLikes").withIndex("by_owner_and_createdAt", q => q.eq("owner", owner)).order("desc").paginate(args.paginationOpts);
    return {...result, page: result.page.map(row => ({pathname: row.pathname, title: row.title ?? row.pathname, createdAt: row.createdAt ?? row._creationTime}))};
  },
});

export const listMine = query({
  args: {paginationOpts: paginationOptsValidator},
  returns: paginationResultValidator(v.object({
    _id: v.id("comments"), pathname: v.string(), articleTitle: v.optional(v.string()),
    body: v.string(), createdAt: v.number(), parentId: v.optional(v.id("comments")), imageCount: v.number(),
  })),
  handler: async (ctx, args) => {
    requireSourceReadsOpen();
    const {tokenIdentifier: owner} = await requireCommentIdentity(ctx);
    accountPagination(args.paginationOpts);
    const result = await ctx.db.query("comments")
      .withIndex("by_owner_and_deletedAt_and_createdAt", q => q.eq("owner", owner).eq("deletedAt", undefined))
      .order("desc").paginate(args.paginationOpts);
    return {...result, page: result.page.map(row => ({
      _id: row._id, pathname: row.pathname, body: row.body, createdAt: row.createdAt,
      ...(row.parentId ? {parentId: row.parentId} : {}), imageCount: Math.min(row.imageIds?.length ?? 0, 4),
    }))};
  },
});

const adminComment = v.object({
  id: v.id("comments"), pathname: v.string(), articleTitle: v.string(), authorName: v.string(),
  summary: v.string(), createdAt: v.number(), isReply: v.boolean(), imageCount: v.number(),
});

export const listAdmin = query({
  args: {paginationOpts: paginationOptsValidator},
  returns: paginationResultValidator(adminComment),
  handler: async (ctx, args) => {
    requireSourceReadsOpen();
    await requireCommentModerator(ctx);
    accountPagination(args.paginationOpts);
    const result = await ctx.db.query("comments")
      .withIndex("by_deletedAt_and_createdAt", q => q.eq("deletedAt", undefined))
      .order("desc").paginate(args.paginationOpts);
    return {...result, page: result.page.map(row => ({
      id: row._id, pathname: row.pathname, articleTitle: row.articleTitle?.trim() || row.pathname,
      authorName: row.authorName.trim() || "读者",
      summary: Array.from(row.body).slice(0, 280).join(""), createdAt: row.createdAt,
      isReply: row.parentId !== undefined, imageCount: Math.min(row.imageIds?.length ?? 0, 4),
    }))};
  },
});

export const setCommentLike = mutation({
  args: {pathname: v.string(), commentId: v.id("comments"), liked: v.boolean()}, returns: v.boolean(),
  handler: async (ctx, args) => {
    await requireAdmissionOpen(ctx);
    const {tokenIdentifier: owner} = await requireCommentIdentity(ctx);
    const pathname = canonicalPathname(args.pathname);
    const comment = await ctx.db.get("comments", args.commentId);
    if (!comment || comment.pathname !== pathname || comment.deletedAt !== undefined) invalid("评论不存在、已删除或不属于当前文章。");
    const existing = await ctx.db.query("commentLikes").withIndex("by_commentId_and_owner", q => q.eq("commentId", comment._id).eq("owner", owner)).unique();
    if (Boolean(existing) === args.liked) return args.liked;
    await rateLimiter.limit(ctx, "likes", {key: owner, throws: true});
    if (existing) await ctx.db.delete("commentLikes", existing._id);
    else await ctx.db.insert("commentLikes", {commentId: comment._id, owner});
    await ctx.db.patch("comments", comment._id, {likeCount: (comment.likeCount ?? 0) + (args.liked ? 1 : -1)});
    return args.liked;
  },
});

const publicComment = v.object({
  id: v.id("comments"), authorName: v.string(), authorImageUrl: v.optional(v.string()), body: v.string(), createdAt: v.number(),
  canDelete: v.boolean(), deleted: v.boolean(), likeCount: v.number(), likedByMe: v.boolean(), images: v.array(imageResult),
  replyTo: v.optional(v.object({id: v.id("comments"), authorName: v.string(), deleted: v.boolean()})),
});

export const list = query({
  args: {pathname: v.string(), paginationOpts: paginationOptsValidator}, returns: paginationResultValidator(publicComment),
  handler: async (ctx, args) => {
    requireSourceReadsOpen();
    const identity = await requireCommentIdentity(ctx);
    const viewer = identity.tokenIdentifier;
    const pathname = canonicalPathname(args.pathname);
    const options = args.paginationOpts;
    if (!Number.isInteger(options.numItems) || options.numItems < 1 || options.numItems > 30 ||
      (options.maximumRowsRead !== undefined && (!Number.isInteger(options.maximumRowsRead) || options.maximumRowsRead < 1 || options.maximumRowsRead > 60)) ||
      (options.maximumBytesRead !== undefined && (!Number.isInteger(options.maximumBytesRead) || options.maximumBytesRead < 1 || options.maximumBytesRead > 1_000_000))) invalid("每次最多加载 30 条评论。");
    const result = await ctx.db.query("comments").withIndex("by_pathname_and_createdAt", q => q.eq("pathname", pathname)).order("desc").paginate(options);
    return {...result, page: await Promise.all(result.page.map(async row => {
      const parent = row.parentId ? await ctx.db.get("comments", row.parentId) : null;
      const deleted = row.deletedAt !== undefined;
      const liked = deleted ? null : await ctx.db.query("commentLikes").withIndex("by_commentId_and_owner", q => q.eq("commentId", row._id).eq("owner", viewer)).unique();
      return {
        id: row._id, authorName: deleted ? "已删除的评论" : row.authorName, body: deleted ? "" : row.body, createdAt: row.createdAt,
        canDelete: !deleted && (isCommentModerator(identity) || row.owner === viewer), deleted,
        likeCount: deleted ? 0 : row.likeCount ?? 0, likedByMe: Boolean(liked),
        images: deleted ? [] : await readCommentImages(ctx, row),
        ...(!deleted && row.authorImageUrl ? {authorImageUrl: row.authorImageUrl} : {}),
        ...(parent && parent.pathname === pathname ? {replyTo: {id: parent._id, authorName: parent.deletedAt !== undefined ? "已删除的评论" : parent.authorName, deleted: parent.deletedAt !== undefined}} : {}),
      };
    }))};
  },
});

export const syncMyAuthorImage = mutation({
  args: {}, returns: v.object({updated: v.number()}),
  handler: async ctx => {
    await requireAdmissionOpen(ctx);
    const identity = await requireCommentIdentity(ctx);
    const authorImageUrl = commentAuthorImageUrl(identity);
    if (!authorImageUrl) return {updated: 0};
    const owner = identity.tokenIdentifier;
    const status = await rateLimiter.limit(ctx, "commentAvatarSync", {key: owner});
    if (!status.ok) return {updated: 0};
    const rows = await ctx.db.query("comments")
      .withIndex("by_owner_and_deletedAt_and_createdAt", q => q.eq("owner", owner).eq("deletedAt", undefined))
      .take(AUTHOR_IMAGE_SYNC_BATCH);
    const stale = rows.filter(row => row.authorImageUrl !== authorImageUrl);
    await Promise.all(stale.map(row => ctx.db.patch("comments", row._id, {authorImageUrl})));
    return {updated: stale.length};
  },
});

export const add = mutation({
  args: {
    pathname: v.string(), body: v.string(), parentId: v.optional(v.id("comments")),
    imageIds: v.optional(v.array(v.id("commentImages"))), articleTitle: v.optional(v.string()),
  },
  returns: v.id("comments"),
  handler: async (ctx, args) => {
    await requireAdmissionOpen(ctx);
    const identity = await requireCommentIdentity(ctx);
    const owner = identity.tokenIdentifier;
    const pathname = canonicalPathname(args.pathname);
    const authorName = commentAuthorName(identity);
    const authorImageUrl = commentAuthorImageUrl(identity);
    const body = args.body.trim();
    const imageIds = args.imageIds ?? [];
    const articleTitle = args.articleTitle?.trim();
    if (articleTitle !== undefined && (!articleTitle || articleTitle.length > 160 || /[\u0000-\u001f\u007f]/u.test(articleTitle))) invalid("文章标题须为 1–160 个字符。");
    if ((!body && !imageIds.length) || body.length > 4_000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(body)) invalid("请填写 1–4,000 字的评论，或上传图片。");
    if (imageIds.length > 4 || new Set(imageIds).size !== imageIds.length) invalid("每条评论最多上传 4 张不同的图片。");
    if (args.parentId) {
      const parent = await ctx.db.get("comments", args.parentId);
      if (!parent || parent.pathname !== pathname || parent.deletedAt !== undefined) invalid("回复的评论不存在、已删除或不属于当前文章。");
    }
    await rateLimiter.limit(ctx, "commentWrites", {key: owner, throws: true});
    await ensureEmailPreferences(ctx, identity);
    const stats = await readStats(ctx, pathname);
    const id = await ctx.db.insert("comments", {
      owner, pathname, authorName, body, createdAt: Date.now(), parentId: args.parentId, imageIds, likeCount: 0,
      ...(authorImageUrl ? {authorImageUrl} : {}), ...(articleTitle ? {articleTitle} : {}),
    });
    await bindImages(ctx, imageIds, id, owner);
    await updateStats(ctx, pathname, stats, 1, 0);
    await notifyCommentCreated(ctx, id);
    return id;
  },
});

export const remove = mutation({
  args: {id: v.id("comments")}, returns: v.null(),
  handler: async (ctx, args) => {
    await requireAdmissionOpen(ctx);
    const identity = await requireCommentIdentity(ctx);
    const owner = identity.tokenIdentifier;
    const row = await ctx.db.get("comments", args.id);
    if (!row) return null;
    if (!isCommentModerator(identity) && row.owner !== owner) throw new ConvexError({code: "FORBIDDEN", message: "只能删除自己的评论。"});
    if (row.deletedAt !== undefined) return null;
    await rateLimiter.limit(ctx, "commentWrites", {key: owner, throws: true});
    const stats = await readStats(ctx, row.pathname);
    await deleteImages(ctx, row);
    await ctx.db.patch("comments", row._id, {deletedAt: Date.now(), body: "", authorName: "", authorImageUrl: undefined, imageIds: [], likeCount: 0});
    await updateStats(ctx, row.pathname, stats, -1, 0);
    return null;
  },
});
