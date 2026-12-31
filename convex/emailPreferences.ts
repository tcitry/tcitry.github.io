import {ConvexError, v} from "convex/values";
import type {UserIdentity} from "convex/server";
import type {Doc} from "./_generated/dataModel";
import {env, internalMutation, mutation, query, type MutationCtx, type QueryCtx} from "./_generated/server";
import {invalid, requireCommentIdentity} from "./commentShared";
import {getEmailProvider} from "./emailProvider";
import {isConsultationAuthor} from "./membership";
import {
  defaultEmailFlags, newUnsubscribeToken, type EmailCategory, verifiedEmail,
} from "./emailShared";
import {requireAdmissionOpen, requireSourceReadsOpen} from "./writeBarrier";

const categoryValidator = v.union(
  v.literal("commentReply"),
  v.literal("likes"),
  v.literal("newComment"),
  v.literal("newsletter"),
);

const preferencesView = v.object({
  enabled: v.boolean(),
  commentReply: v.boolean(),
  likes: v.boolean(),
  newComment: v.boolean(),
  newsletter: v.boolean(),
  cachedEmail: v.union(v.string(), v.null()),
  emailDisabled: v.boolean(),
  commentReplyDeliveryEnabled: v.boolean(),
  isAdmin: v.boolean(),
});

function isPreferencesAdmin(owner: string) {
  const author = env.CONSULTATION_ADMIN_TOKEN_IDENTIFIER?.trim();
  return Boolean(author && author === owner);
}

async function requireOriginalWriter(ctx: MutationCtx) {
  if (env.EMAIL_UNSUBSCRIBE_TARGET) throw new ConvexError({code:"UNAVAILABLE",message:"请刷新后重试。"});
  await requireAdmissionOpen(ctx);
}

function viewFromDoc(doc: Doc<"emailPreferences">) {
  return {
    enabled: doc.enabled,
    commentReply: doc.commentReply,
    likes: doc.likes,
    newComment: doc.newComment,
    newsletter: doc.newsletter,
    cachedEmail: doc.cachedEmail ?? null,
    commentReplyDeliveryEnabled: getEmailProvider() !== null,
    emailDisabled: doc.emailDisabledAt !== undefined,
    isAdmin: isPreferencesAdmin(doc.owner),
  };
}

async function findByOwner(ctx: Pick<QueryCtx | MutationCtx, "db">, owner: string) {
  return await ctx.db.query("emailPreferences").withIndex("by_owner", q => q.eq("owner", owner)).unique();
}

async function findByToken(ctx: Pick<QueryCtx | MutationCtx, "db">, token: string) {
  const trimmed = token.trim();
  if (!trimmed || trimmed.length > 128) return null;
  return await ctx.db.query("emailPreferences").withIndex("by_unsubscribeToken", q => q.eq("unsubscribeToken", trimmed)).unique();
}

export async function ensureEmailPreferences(ctx: MutationCtx, identity: UserIdentity) {
  await requireOriginalWriter(ctx);
  const owner = identity.tokenIdentifier;
  const existing = await findByOwner(ctx, owner);
  const email = verifiedEmail(identity);
  const now = Date.now();
  if (existing) {
    if (email && existing.cachedEmail !== email) {
      await ctx.db.patch("emailPreferences", existing._id, {cachedEmail: email, updatedAt: now});
    }
    return existing._id;
  }
  const defaults = defaultEmailFlags();
  return await ctx.db.insert("emailPreferences", {
    owner,
    ...defaults,
    unsubscribeToken: newUnsubscribeToken(),
    ...(email ? {cachedEmail: email} : {}),
    updatedAt: now,
  });
}

export const getMine = query({
  args: {},
  returns: preferencesView,
  handler: async ctx => {
    requireSourceReadsOpen();
    const identity = await requireCommentIdentity(ctx);
    const existing = await findByOwner(ctx, identity.tokenIdentifier);
    if (!existing) {
      const defaults = defaultEmailFlags();
      const email = verifiedEmail(identity);
      return {
        ...defaults,
        cachedEmail: email,
        commentReplyDeliveryEnabled: getEmailProvider() !== null,
        emailDisabled: false,
        isAdmin: isConsultationAuthor(identity),
      };
    }
    return viewFromDoc(existing);
  },
});

export const updateMine = mutation({
  args: {
    enabled: v.optional(v.boolean()),
    commentReply: v.optional(v.boolean()),
    likes: v.optional(v.boolean()),
    newComment: v.optional(v.boolean()),
    newsletter: v.optional(v.boolean()),
  },
  returns: preferencesView,
  handler: async (ctx, args) => {
    const identity = await requireCommentIdentity(ctx);
    await ensureEmailPreferences(ctx, identity);
    const existing = await findByOwner(ctx, identity.tokenIdentifier);
    if (!existing) throw new ConvexError({code: "NOT_FOUND", message: "邮件偏好暂时不可用。"});
    const patch: Partial<Doc<"emailPreferences">> = {updatedAt: Date.now()};
    const isAdmin = isConsultationAuthor(identity);
    for (const key of ["enabled", "commentReply", "likes", "newComment", "newsletter"] as const) {
      if (args[key] === undefined) continue;
      if (key === "newComment" && args[key] === true && !isAdmin) continue;
      patch[key] = args[key];
    }
    const email = verifiedEmail(identity);
    if (email) patch.cachedEmail = email;
    if (patch.enabled === true && existing.emailDisabledAt !== undefined) patch.emailDisabledAt = undefined;
    await ctx.db.patch("emailPreferences", existing._id, patch);
    const updated = await ctx.db.get("emailPreferences", existing._id);
    if (!updated) throw new ConvexError({code: "NOT_FOUND", message: "邮件偏好暂时不可用。"});
    return viewFromDoc(updated);
  },
});

export const getByToken = query({
  args: {token: v.string()},
  returns: v.union(preferencesView, v.null()),
  handler: async (ctx, {token}) => {
    requireSourceReadsOpen();
    const doc = await findByToken(ctx, token);
    return doc ? viewFromDoc(doc) : null;
  },
});

async function applyUnsubscribe(ctx: MutationCtx, args: {token: string; category?: EmailCategory; all?: boolean}) {
  await requireOriginalWriter(ctx);
  const doc = await findByToken(ctx, args.token);
  if (!doc) invalid("退订链接无效或已过期。");
  const patch: Partial<Doc<"emailPreferences">> = {updatedAt: Date.now()};
  if (args.all) {
    patch.enabled = false;
    patch.commentReply = false;
    patch.likes = false;
    patch.newComment = false;
    patch.newsletter = false;
  } else if (args.category) {
    patch[args.category] = false;
  } else {
    patch.commentReply = false;
  }
  if (Object.keys(patch).every(k=>k==="updatedAt" || doc[k as keyof typeof doc]===false)) return viewFromDoc(doc);
  await ctx.db.patch("emailPreferences", doc._id, patch);
  const updated = await ctx.db.get("emailPreferences", doc._id);
  if (!updated) invalid("退订链接无效或已过期。");
  return viewFromDoc(updated);
}

export const unsubscribeByToken = mutation({
  args: {
    token: v.string(),
    category: v.optional(categoryValidator),
    all: v.optional(v.boolean()),
  },
  returns: preferencesView,
  handler: async (ctx, args) => applyUnsubscribe(ctx, args),
});

export const unsubscribeByTokenInternal = internalMutation({
  args: {
    token: v.string(),
    category: v.optional(categoryValidator),
    all: v.optional(v.boolean()),
  },
  returns: v.union(v.null(),v.boolean()),
  handler: async (ctx,args) => {
    if (!await findByToken(ctx,args.token)) return null;
    await applyUnsubscribe(ctx,args);
    return true;
  },
});

// Operator rollback only. Keep the public source closed and the old URL
// relaying to the inbox until its last receipt is acknowledged.
export const replayFrozenOptOut = internalMutation({
  args: {token:v.string(), category:v.union(categoryValidator,v.literal("enabled"),v.null())},
  returns:v.boolean(),
  handler:async (ctx,{token,category}) => {
    if (env.EMAIL_UNSUBSCRIBE_TARGET!=="cloudflare" || env.CLOUDFLARE_EMAIL_ENABLED==="true") return false;
    const doc = await findByToken(ctx,token);
    if (!doc || doc.unsubscribeToken!==token) return false;
    const keys = category===null ? ["enabled","commentReply","likes","newComment","newsletter"] as const : [category];
    if (keys.some(key=>doc[key]!==false)) {
      const patch = Object.fromEntries(keys.map(key=>[key,false]));
      await ctx.db.patch("emailPreferences",doc._id,{...patch,updatedAt:Math.max(Date.now(),doc.updatedAt+1)});
    }
    const saved = await ctx.db.get("emailPreferences",doc._id);
    return !!saved && saved.unsubscribeToken===token && keys.every(key=>saved[key]===false);
  },
});

export const updateByToken = mutation({
  args: {
    token: v.string(),
    enabled: v.optional(v.boolean()),
    commentReply: v.optional(v.boolean()),
    likes: v.optional(v.boolean()),
    newComment: v.optional(v.boolean()),
    newsletter: v.optional(v.boolean()),
  },
  returns: preferencesView,
  handler: async (ctx, args) => {
    await requireOriginalWriter(ctx);
    const doc = await findByToken(ctx, args.token);
    if (!doc) invalid("退订链接无效或已过期。");
    const patch: Partial<Doc<"emailPreferences">> = {updatedAt: Date.now()};
    const isAdmin = isPreferencesAdmin(doc.owner);
    for (const key of ["enabled", "commentReply", "likes", "newComment", "newsletter"] as const) {
      if (args[key] === undefined) continue;
      if (key === "newComment" && args[key] === true && !isAdmin) continue;
      patch[key] = args[key];
    }
    if (patch.enabled === true && doc.emailDisabledAt !== undefined) patch.emailDisabledAt = undefined;
    await ctx.db.patch("emailPreferences", doc._id, patch);
    const updated = await ctx.db.get("emailPreferences", doc._id);
    if (!updated) invalid("退订链接无效或已过期。");
    return viewFromDoc(updated);
  },
});

export function categoryEnabled(doc: Doc<"emailPreferences">, category: EmailCategory) {
  if (!doc.enabled || doc.emailDisabledAt !== undefined) return false;
  return doc[category];
}
