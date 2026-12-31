import {v, type Infer} from "convex/values";
import type {Doc} from "./_generated/dataModel";
import {internal} from "./_generated/api";
import {internalAction, internalMutation, type MutationCtx} from "./_generated/server";
import {
  EMAIL_THROTTLE_MS, articleTitleFromPath, commentThreadKey, markdownExcerpt, siteUrl,
} from "./emailShared";
import {getEmailProvider, type EmailResult} from "./emailProvider";
import {categoryEnabled} from "./emailPreferences";
import {publicArticleTitle} from "./assistantPublicSearch";
import {requireAdmissionOpen, requireSettlementOpen} from "./writeBarrier";

const sendPayload = v.union(
  v.null(),
  v.object({
    logId: v.id("emailSendLog"),
    email: v.string(),
    subject: v.string(),
    text: v.string(),
    html: v.string(),
    listUnsubscribe: v.string(),
    idempotencyKey: v.string(),
    threadKey: v.string(),
  }),
);

async function commentRootId(ctx: Pick<MutationCtx, "db">, comment: Doc<"comments">) {
  let current = comment;
  while (current.parentId) {
    const parent = await ctx.db.get("comments", current.parentId);
    if (!parent || parent.pathname !== comment.pathname) break;
    current = parent;
  }
  return current._id;
}

export const prepareCommentReplyEmail = internalMutation({
  args: {notificationId: v.id("notifications"), now: v.number()},
  returns: sendPayload,
  handler: async (ctx, {notificationId, now}) => {
    await requireAdmissionOpen(ctx);
    const notification = await ctx.db.get("notifications", notificationId);
    const existingLog = await ctx.db.query("emailSendLog").withIndex("by_notificationId", q => q.eq("notificationId", notificationId)).unique();
    if (existingLog) return null;
    async function skip(reason: string) {
      await ctx.db.insert("emailSendLog", {
        notificationId, recipient: notification?.recipient ?? "", email: "", status: "skipped", reason, createdAt: now,
      });
      return null;
    }
    if (!notification || notification.kind !== "comment_reply" || !notification.commentId) {
      return skip("invalid_notification");
    }
    const reply = await ctx.db.get("comments", notification.commentId);
    if (!reply || reply.deletedAt !== undefined || !reply.parentId) {
      return skip("comment_unavailable");
    }
    const parent = await ctx.db.get("comments", reply.parentId);
    if (!parent || parent.deletedAt !== undefined || parent.owner !== notification.recipient || parent.owner === reply.owner) {
      return skip("self_or_invalid_reply");
    }
    const prefs = await ctx.db.query("emailPreferences").withIndex("by_owner", q => q.eq("owner", notification.recipient)).unique();
    if (!prefs || !categoryEnabled(prefs, "commentReply")) {
      return skip("preferences_disabled");
    }
    const email = prefs.cachedEmail;
    if (!email) {
      return skip("no_verified_email");
    }
    const rootId = await commentRootId(ctx, reply);
    const threadKey = commentThreadKey(reply.pathname, reply.parentId, rootId);
    const throttle = await ctx.db.query("emailThreadThrottle").withIndex("by_recipient_and_threadKey", q => q.eq("recipient", notification.recipient).eq("threadKey", threadKey)).unique();
    if (throttle && now - throttle.lastSentAt < EMAIL_THROTTLE_MS) {
      return skip("throttled");
    }
    const title = publicArticleTitle(reply.pathname) ?? articleTitleFromPath(reply.pathname);
    const excerpt = markdownExcerpt(reply.body);
    const origin = siteUrl();
    if (!origin) return skip("invalid_site_url");
    const commentUrl = `${origin}${reply.pathname}#comment-${reply._id}`;
    const unsubscribeUrl = `${origin}/email/unsubscribe/?token=${encodeURIComponent(prefs.unsubscribeToken)}`;
    const oneClick = new URL("/email/unsubscribe", origin);
    oneClick.searchParams.set("token", prefs.unsubscribeToken);
    oneClick.searchParams.set("category", "commentReply");
    const subject = `「${title}」收到新回复`;
    const text = [
      `${reply.authorName} 回复了你的评论：`,
      "",
      excerpt,
      "",
      `查看回复：${commentUrl}`,
      "",
      `管理邮件通知：${unsubscribeUrl}`,
      `退订评论回复邮件：${unsubscribeUrl}&category=commentReply`,
    ].join("\n");
    const html = `<!DOCTYPE html><html lang="zh-CN"><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;line-height:1.6;color:#111;">
<p><strong>${escapeHtml(reply.authorName)}</strong> 在「${escapeHtml(title)}」回复了你的评论：</p>
<blockquote style="margin:1em 0;padding:.75em 1em;border-left:3px solid #ddd;color:#333;">${escapeHtml(excerpt)}</blockquote>
<p><a href="${escapeHtml(commentUrl)}">查看回复</a></p>
<hr style="border:none;border-top:1px solid #eee;margin:1.5em 0;">
<p style="font-size:12px;color:#666;">
<a href="${escapeHtml(unsubscribeUrl)}">管理邮件通知</a> ·
<a href="${escapeHtml(`${unsubscribeUrl}&category=commentReply`)}">退订评论回复</a>
</p>
</body></html>`;
    // Reserve this notification in the same transaction as the duplicate check.
    // A crash after the external call must not cause an automatic duplicate.
    const idempotencyKey = `comment-reply:${notificationId}`;
    const logId = await ctx.db.insert("emailSendLog", {
      notificationId, recipient: notification.recipient, email, status: "pending", idempotencyKey, createdAt: now,
    });
    return {logId, email, subject, text, html, listUnsubscribe: `<${oneClick.href}>`, idempotencyKey, threadKey};
  },
});

export const finishEmailSend = internalMutation({
  args: {
    logId: v.id("emailSendLog"),
    threadKey: v.string(),
    status: v.union(v.literal("sent"), v.literal("queued"), v.literal("failed")),
    reason: v.optional(v.string()),
    providerMessageId: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, {logId, threadKey, status, reason, providerMessageId}) => {
    await requireSettlementOpen(ctx);
    const log = await ctx.db.get("emailSendLog", logId);
    if (!log || log.status !== "pending") return null;
    await ctx.db.patch("emailSendLog", logId, {status, reason, providerMessageId});
    const now = Date.now();
    if (status === "failed") {
      if (reason === "permanent_bounce" || reason === "complaint" || reason === "suppressed") {
        const prefs = await ctx.db.query("emailPreferences").withIndex("by_owner", q => q.eq("owner", log.recipient)).unique();
        // Never disable a replacement address on a delayed response.
        if (prefs && prefs.cachedEmail === log.email && prefs.emailDisabledAt === undefined) {
          await ctx.db.patch("emailPreferences", prefs._id, {enabled: false, emailDisabledAt: now, updatedAt: now});
        }
      }
      return null;
    }
    const recipient = log.recipient;
    const throttle = await ctx.db.query("emailThreadThrottle").withIndex("by_recipient_and_threadKey", q => q.eq("recipient", recipient).eq("threadKey", threadKey)).unique();
    if (throttle) await ctx.db.patch("emailThreadThrottle", throttle._id, {lastSentAt: now});
    else await ctx.db.insert("emailThreadThrottle", {recipient, threadKey, lastSentAt: now});
    return null;
  },
});

export const sendCommentReplyEmail = internalAction({
  args: {notificationId: v.id("notifications")},
  returns: v.null(),
  handler: async (ctx, {notificationId}) => {
    const provider = getEmailProvider();
    if (!provider) return null;
    const prepared: Infer<typeof sendPayload> = await ctx.runMutation(
      internal.emailNotifications.prepareCommentReplyEmail, {notificationId, now: Date.now()},
    );
    if (!prepared) return null;
    const {logId, email, subject, text, html, listUnsubscribe, idempotencyKey, threadKey} = prepared;
    let result: EmailResult;
    try {
      result = await provider.send({
        to: email, subject, text, html, idempotencyKey,
        headers: {"List-Unsubscribe": listUnsubscribe, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click"},
      });
    } catch {
      // Provider exceptions may contain recipient addresses or credentials.
      result = {status: "failed", reason: "unavailable"};
    }
    await ctx.runMutation(internal.emailNotifications.finishEmailSend, {
      logId, threadKey, status: result.status, providerMessageId: result.messageId,
      reason: result.status === "failed" ? result.reason : undefined,
    });
    return null;
  },
});

function escapeHtml(value: string) {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
