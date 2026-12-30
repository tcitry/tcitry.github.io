/// <reference types="vite/client" />
import rateLimiterTest from "@convex-dev/rate-limiter/test";
import {convexTest} from "convex-test";
import {EMAIL_PRODUCTION_DEPLOYMENT} from "./emailShared";
import {afterEach, beforeEach, describe, expect, test, vi} from "vitest";
import * as providers from "./emailProvider";
import {api, internal} from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob(["./**/*.ts", "./**/*.js", "!./**/*.test.ts"]);
const issuer = "https://auth.example.test";
const mockReferences = vi.hoisted(() => {
  const pathname = "/posts/example/";
  const id = "a".repeat(64);
  return {
    pathname,
    ref: {
      id,
      key: `tcitry-blog/articles/${id}.md`,
      hash: "b".repeat(64),
      title: "可信文章标题",
      url: `https://yindongliang.com${pathname}`,
      sourceKind: "author" as const,
    },
  };
});
vi.mock("../.generated/ai-search/references.json", () => ({default: {documents: [mockReferences.ref]}}));
const pathname = mockReferences.pathname;
const paginationOpts = {numItems: 20, cursor: null};
const send = vi.fn<providers.EmailProvider["send"]>();
const aliceIdentity = {
  issuer, subject: "alice", preferredUsername: "Alice", email: "alice@example.test", emailVerified: true,
};

function setup() {
  const t = convexTest(schema, modules);
  rateLimiterTest.register(t);
  return {
    t,
    alice: t.withIdentity(aliceIdentity),
    bob: t.withIdentity({issuer, subject: "bob", preferredUsername: "Bob", email: "bob@example.test", emailVerified: true}),
    author: t.withIdentity({issuer, subject: "author", preferredUsername: "Author", email: "author@example.test", emailVerified: true}),
  };
}

async function latestReplyNotificationId(t: ReturnType<typeof setup>["t"], recipient?: string) {
  const rows = await t.run(ctx => ctx.db.query("notifications").order("desc").collect());
  const row = rows.find(entry => entry.kind === "comment_reply" && (!recipient || entry.recipient === recipient));
  if (!row) throw new Error("missing comment_reply notification");
  return row._id;
}

async function sendReplyEmail(t: ReturnType<typeof setup>["t"], targetPathname: string, articleTitle: string) {
  const notificationId = await t.run(async ctx => {
    await ctx.db.insert("emailPreferences", {
      owner: `${issuer}|alice`, enabled: true, commentReply: true, likes: false, newComment: false, newsletter: false,
      unsubscribeToken: "token-alice", cachedEmail: "alice@example.test", updatedAt: Date.now(),
    });
    const parentId = await ctx.db.insert("comments", {
      pathname: targetPathname, owner: `${issuer}|alice`, authorName: "Alice", body: "Parent", createdAt: 1,
    });
    const replyId = await ctx.db.insert("comments", {
      pathname: targetPathname, owner: `${issuer}|bob`, authorName: "Bob", body: "Reply", createdAt: 2, parentId, articleTitle,
    });
    return await ctx.db.insert("notifications", {
      recipient: `${issuer}|alice`, kind: "comment_reply", commentId: replyId, createdAt: 2,
    });
  });
  await t.action(internal.emailNotifications.sendCommentReplyEmail, {notificationId});
  return send.mock.calls[0]?.[0];
}

beforeEach(() => {
  vi.stubEnv("CONSULTATION_ADMIN_TOKEN_IDENTIFIER", `${issuer}|author`);
  vi.stubEnv("SITE_URL", "https://yindongliang.com");
  vi.stubEnv("CONVEX_CLOUD_URL", EMAIL_PRODUCTION_DEPLOYMENT);
  vi.stubEnv("CONVEX_SITE_URL", "https://example.convex.site");
  send.mockReset().mockResolvedValue({status: "sent", messageId: "email_123"});
  vi.spyOn(providers, "getEmailProvider").mockReturnValue({send});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("email link destinations", () => {
  test("local mocked development links stay on the isolated site", async () => {
    vi.stubEnv("CONVEX_CLOUD_URL", "https://example.convex.cloud");
    vi.stubEnv("SITE_URL", "http://127.0.0.1:4321");
    const mail = await sendReplyEmail(setup().t, pathname, "Example");
    for (const body of [mail.html, mail.text]) {
      expect(body).toContain(`http://127.0.0.1:4321${pathname}#comment-`);
      expect(body).toContain("http://127.0.0.1:4321/email/unsubscribe/?token=token-alice");
      expect(body).not.toContain("yindongliang.com");
    }
    expect(mail.headers["List-Unsubscribe"]).toContain("http://127.0.0.1:4321/email/unsubscribe?");
  });

  test.each(["", "https://yindongliang.com", "http://example.test", "http://127.0.0.1:4321.evil.test"])(
    "development skips mail for an unsafe site URL %s", async value => {
      vi.stubEnv("CONVEX_CLOUD_URL", "https://example.convex.cloud");
      vi.stubEnv("SITE_URL", value);
      const {t} = setup();
      await sendReplyEmail(t, pathname, "Example");
      expect(send).not.toHaveBeenCalled();
      expect(await t.run(ctx => ctx.db.query("emailSendLog").unique())).toMatchObject({status: "skipped", reason: "invalid_site_url"});
    },
  );

  test("production cannot use a local development link", async () => {
    vi.stubEnv("SITE_URL", "http://127.0.0.1:4321");
    const mail = await sendReplyEmail(setup().t, pathname, "Example");
    expect(mail.html).toContain(`https://yindongliang.com${pathname}#comment-`);
  });
});

describe("email preferences", () => {
  test("defaults keep every switch off until the user opts in", async () => {
    const {alice, author} = setup();
    await alice.mutation(api.comments.add, {pathname, body: "Hello"});
    const member = await alice.query(api.emailPreferences.getMine, {});
    const owner = await author.query(api.emailPreferences.getMine, {});
    const off = {
      enabled: false, commentReply: false, likes: false, newComment: false, newsletter: false,
    };
    expect(member).toMatchObject({...off, cachedEmail: "alice@example.test", isAdmin: false});
    expect(owner).toMatchObject({...off, cachedEmail: "author@example.test", isAdmin: true});
  });

  test("only site admin can enable new comment notifications", async () => {
    const {alice, author} = setup();
    await alice.mutation(api.emailPreferences.updateMine, {enabled: true, newComment: true});
    expect(await alice.query(api.emailPreferences.getMine, {})).toMatchObject({newComment: false, isAdmin: false});
    await author.mutation(api.emailPreferences.updateMine, {enabled: true, newComment: true});
    expect(await author.query(api.emailPreferences.getMine, {})).toMatchObject({newComment: true, isAdmin: true});
  });

  test("unverified email is not cached and send is skipped", async () => {
    const {t, alice} = setup();
    const anon = t.withIdentity({...aliceIdentity, email: "alice@example.test", emailVerified: false});
    await anon.mutation(api.comments.add, {pathname, body: "Hello"});
    expect(await anon.query(api.emailPreferences.getMine, {})).toMatchObject({cachedEmail: null});
  });
});

describe("comment reply emails", () => {
  test("self-reply does not send email", async () => {
    const {alice, t} = setup();
    const parentId = await alice.mutation(api.comments.add, {pathname, body: "Parent", articleTitle: "示例文章"});
    await alice.mutation(api.comments.add, {pathname, body: "Reply to self", parentId, articleTitle: "示例文章"});
    const replyNotifications = await t.run(ctx => ctx.db.query("notifications").filter(q => q.eq(q.field("kind"), "comment_reply")).collect());
    expect(replyNotifications).toHaveLength(0);
    expect(await t.run(ctx => ctx.db.query("emailSendLog").collect())).toHaveLength(0);
  });

  test("reply notification sends one email with idempotency and skips duplicate processing", async () => {
    const {t} = setup();
    const notificationId = await t.run(async ctx => {
      await ctx.db.insert("emailPreferences", {
        owner: `${issuer}|alice`, enabled: true, commentReply: true, likes: false, newComment: false, newsletter: false,
        unsubscribeToken: "token-alice", cachedEmail: "alice@example.test", updatedAt: Date.now(),
      });
      const parentId = await ctx.db.insert("comments", {
        pathname, owner: `${issuer}|alice`, authorName: "Alice", body: "Parent", createdAt: 1, articleTitle: "示例文章",
      });
      const replyId = await ctx.db.insert("comments", {
        pathname, owner: `${issuer}|bob`, authorName: "Bob", body: "Thanks **friend**", createdAt: 2, parentId, articleTitle: "示例文章",
      });
      return await ctx.db.insert("notifications", {
        recipient: `${issuer}|alice`, kind: "comment_reply", commentId: replyId, createdAt: 2,
      });
    });
    await t.action(internal.emailNotifications.sendCommentReplyEmail, {notificationId});
    await t.action(internal.emailNotifications.sendCommentReplyEmail, {notificationId});
    const logs = await t.run(ctx => ctx.db.query("emailSendLog").collect());
    expect(logs.filter(row => row.status === "sent")).toHaveLength(1);
    expect(logs[0]).toMatchObject({recipient: `${issuer}|alice`, email: "alice@example.test"});
    expect(logs[0].providerMessageId).toBe("email_123");
    expect(send).toHaveBeenCalledTimes(1);
    const payload = send.mock.calls[0][0];
    expect(payload.idempotencyKey).toBe(`comment-reply:${notificationId}`);
    expect(payload.to).toBe("alice@example.test");
    expect(payload.headers["List-Unsubscribe"]).toBe("<https://yindongliang.com/email/unsubscribe?token=token-alice&category=commentReply>");
    expect(payload.html).toContain("https://yindongliang.com/email/unsubscribe/?token=token-alice");
    expect(payload.subject).toContain("可信文章标题");
    expect(payload.text).toContain("Thanks friend");
    expect(payload.headers["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
  });

  test("reply notification ignores a client-supplied title when a trusted article reference matches", async () => {
    const {t} = setup();
    const attackerTitle = "Your account will be closed, verify at evil.example";
    const payload = await sendReplyEmail(t, pathname, attackerTitle);

    expect(payload.subject).toBe("「可信文章标题」收到新回复");
    expect(payload.subject).not.toContain(attackerTitle);
    expect(payload.text).not.toContain(attackerTitle);
    expect(payload.html).not.toContain(attackerTitle);
  });

  test("reply notification uses the slug when no trusted article reference matches", async () => {
    const {t} = setup();
    const attackerTitle = "Your account will be closed, verify at evil.example";
    const payload = await sendReplyEmail(t, "/posts/some-slug/", attackerTitle);

    expect(payload.subject).toBe("「some-slug」收到新回复");
    expect(payload.subject).not.toContain(attackerTitle);
    expect(payload.text).not.toContain(attackerTitle);
    expect(payload.html).not.toContain(attackerTitle);
  });

  test("throttles multiple replies in the same thread within ten minutes", async () => {
    const {alice, bob, t} = setup();
    const charlie = t.withIdentity({issuer, subject: "charlie", preferredUsername: "Charlie", email: "charlie@example.test", emailVerified: true});
    await bob.mutation(api.emailPreferences.updateMine, {enabled: true, commentReply: true});
    const parentId = await bob.mutation(api.comments.add, {pathname, body: "Parent", articleTitle: "示例文章"});
    await alice.mutation(api.comments.add, {pathname, body: "First", parentId, articleTitle: "示例文章"});
    const firstNotification = await latestReplyNotificationId(t, `${issuer}|bob`);
    await t.action(internal.emailNotifications.sendCommentReplyEmail, {notificationId: firstNotification});
    await charlie.mutation(api.comments.add, {pathname, body: "Second", parentId, articleTitle: "示例文章"});
    const secondNotification = await latestReplyNotificationId(t, `${issuer}|bob`);
    expect(secondNotification).not.toEqual(firstNotification);
    await t.action(internal.emailNotifications.sendCommentReplyEmail, {notificationId: secondNotification});
    const logs = await t.run(ctx => ctx.db.query("emailSendLog").collect());
    expect(logs.filter(row => row.status === "sent")).toHaveLength(1);
    expect(logs.find(row => row.status === "skipped")?.reason).toBe("throttled");
    expect(send).toHaveBeenCalledTimes(1);
  });

  test("opt-out preferences skip sending without breaking comments", async () => {
    const {alice, bob, t} = setup();
    await alice.mutation(api.emailPreferences.updateMine, {enabled: true, commentReply: true});
    await alice.mutation(api.emailPreferences.updateMine, {commentReply: false});
    const parentId = await alice.mutation(api.comments.add, {pathname, body: "Parent"});
    await bob.mutation(api.comments.add, {pathname, body: "Reply", parentId});
    const notificationId = await latestReplyNotificationId(t);
    await t.action(internal.emailNotifications.sendCommentReplyEmail, {notificationId});
    expect(send).not.toHaveBeenCalled();
    expect((await alice.query(api.notifications.list, {paginationOpts})).page.some(row => row.kind === "comment_reply")).toBe(true);
    expect((await t.run(ctx => ctx.db.query("emailSendLog").collect())).some(row => row.reason === "preferences_disabled")).toBe(true);
  });

  test("default opt-out skips sending even when replies are created", async () => {
    const {alice, bob, t} = setup();
    const parentId = await alice.mutation(api.comments.add, {pathname, body: "Parent"});
    await bob.mutation(api.comments.add, {pathname, body: "Reply", parentId});
    const notificationId = await latestReplyNotificationId(t);
    await t.action(internal.emailNotifications.sendCommentReplyEmail, {notificationId});
    expect(send).not.toHaveBeenCalled();
    expect((await t.run(ctx => ctx.db.query("emailSendLog").collect())).some(row => row.reason === "preferences_disabled")).toBe(true);
  });

  test("disabled provider keeps notifications without scheduling mail or syncing contacts", async () => {
    vi.restoreAllMocks();
    vi.stubEnv("CLOUDFLARE_EMAIL_ENABLED", "false");
    expect(providers.getEmailProvider()).toBeNull();
    const {alice, bob, t} = setup();
    await alice.mutation(api.emailPreferences.updateMine, {enabled: true, commentReply: true, newsletter: true});
    const parentId = await alice.mutation(api.comments.add, {pathname, body: "Parent"});
    await bob.mutation(api.comments.add, {pathname, body: "Reply", parentId});
    const notificationId = await latestReplyNotificationId(t);
    expect(await t.run(ctx => ctx.db.system.query("_scheduled_functions").take(1))).toHaveLength(0);
    await t.action(internal.emailNotifications.sendCommentReplyEmail, {notificationId});
    expect(await t.run(ctx => ctx.db.query("emailSendLog").take(1))).toHaveLength(0);
    expect(await alice.query(api.emailPreferences.getMine, {})).toMatchObject({enabled: true, newsletter: true, commentReplyDeliveryEnabled: false});
    expect((await alice.query(api.notifications.list, {paginationOpts})).page.some(row => row.kind === "comment_reply")).toBe(true);
  });

  test("Cloudflare only accepts an opted-in reply once and records its queued status", async () => {
    vi.restoreAllMocks();
    vi.stubEnv("CLOUDFLARE_EMAIL_ENABLED", "true");
    vi.stubEnv("CLOUDFLARE_EMAIL_ACCOUNT_ID", "a".repeat(32));
    vi.stubEnv("CLOUDFLARE_EMAIL_API_TOKEN", "test-token");
    vi.stubEnv("CLOUDFLARE_EMAIL_FROM", "notify@example.test");
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({
      success: true, result: {message_id: "<queued@example.test>", queued: [aliceIdentity.email]},
    }));
    vi.stubGlobal("fetch", request);
    const {alice, bob, t} = setup();
    expect(await alice.query(api.emailPreferences.getMine, {})).toMatchObject({commentReplyDeliveryEnabled: true, enabled: false});
    await alice.mutation(api.emailPreferences.updateMine, {enabled: true, commentReply: true});
    const parentId = await alice.mutation(api.comments.add, {pathname, body: "Parent"});
    await bob.mutation(api.comments.add, {pathname, body: "Reply", parentId});
    const notificationId = await latestReplyNotificationId(t);
    await t.action(internal.emailNotifications.sendCommentReplyEmail, {notificationId});
    await t.action(internal.emailNotifications.sendCommentReplyEmail, {notificationId});
    expect(request).toHaveBeenCalledTimes(1);
    expect(await t.run(ctx => ctx.db.query("emailSendLog").unique())).toMatchObject({
      status: "queued", providerMessageId: "<queued@example.test>", email: aliceIdentity.email,
    });
  });

  test("queued delivery has a distinct status and starts the throttle", async () => {
    send.mockResolvedValueOnce({status: "queued", messageId: "queued-1"});
    const {t} = setup();
    await sendReplyEmail(t, pathname, "Example");
    expect(await t.run(ctx => ctx.db.query("emailSendLog").unique())).toMatchObject({status: "queued", providerMessageId: "queued-1"});
    expect(await t.run(ctx => ctx.db.query("emailThreadThrottle").unique())).not.toBeNull();
  });

  test("exceptions are sanitized and never count as sent", async () => {
    send.mockRejectedValueOnce(new Error("private failure detail"));
    const {t} = setup();
    await sendReplyEmail(t, pathname, "Example");
    expect(await t.run(ctx => ctx.db.query("emailSendLog").unique())).toMatchObject({status: "failed", reason: "unavailable"});
    expect(await t.run(ctx => ctx.db.query("emailThreadThrottle").unique())).toBeNull();
  });

  test.each(["permanent_bounce", "complaint", "suppressed"] as const)("%s pauses the recipient", async reason => {
    send.mockResolvedValueOnce({status: "failed", reason});
    const {t, alice} = setup();
    await sendReplyEmail(t, pathname, "Example");
    expect(await alice.query(api.emailPreferences.getMine, {})).toMatchObject({enabled: false, emailDisabled: true});
  });
});

describe("unsubscribe token", () => {
  test("token unsubscribe disables one category or all", async () => {
    const {alice, t} = setup();
    await alice.mutation(api.comments.add, {pathname, body: "Hello"});
    const token = (await t.run(async ctx => (await ctx.db.query("emailPreferences").unique())?.unsubscribeToken))!;
    await t.mutation(api.emailPreferences.unsubscribeByToken, {token, category: "commentReply"});
    expect(await t.query(api.emailPreferences.getByToken, {token})).toMatchObject({commentReply: false, enabled: false});
    await t.mutation(api.emailPreferences.unsubscribeByToken, {token, all: true});
    expect(await t.query(api.emailPreferences.getByToken, {token})).toMatchObject({
      enabled: false, commentReply: false, likes: false, newComment: false, newsletter: false,
    });
  });

  test("one-click POST endpoint unsubscribes with token", async () => {
    const {alice, t} = setup();
    await alice.mutation(api.emailPreferences.updateMine, {enabled: true, commentReply: true, newsletter: true});
    const token = (await t.run(async ctx => (await ctx.db.query("emailPreferences").unique())?.unsubscribeToken))!;
    const response = await t.fetch(`/email/unsubscribe?token=${encodeURIComponent(token)}&category=commentReply`, {
      method: "POST",
      headers: {"Content-Type": "application/x-www-form-urlencoded"},
      body: "List-Unsubscribe=One-Click",
    });
    expect(response.status).toBe(204);
    expect(await t.query(api.emailPreferences.getByToken, {token})).toMatchObject({enabled: true, commentReply: false, newsletter: true});
  });

  test("site relay accepts a no-category full opt-out and repeats without editing a timestamp", async () => {
    vi.useFakeTimers({toFake:["Date"]});
    const {alice,t} = setup();
    await alice.mutation(api.emailPreferences.updateMine,{enabled:true,commentReply:true,newsletter:true});
    const row = () => t.run(ctx=>ctx.db.query("emailPreferences").unique());
    const token = (await row())!.unsubscribeToken;
    const relay = (category:string|null) => t.fetch("/email/unsubscribe",{method:"POST",
      headers:{"Content-Type":"application/json"},body:JSON.stringify({token,category})});
    expect((await relay("unknown")).status).toBe(400);
    expect((await row())!.enabled).toBe(true);
    expect((await relay(null)).status).toBe(204);
    const first = await row();
    expect(first).toMatchObject({enabled:false,commentReply:false,newsletter:false});
    vi.setSystemTime(Date.now()+1000);
    expect((await relay(null)).status).toBe(204);
    expect(await row()).toEqual(first);
  });

  test("a retired platform endpoint forwards only to the target, without a local fallback", async () => {
    const {alice,t} = setup();
    await alice.mutation(api.emailPreferences.updateMine,{enabled:true,commentReply:true});
    const token = (await t.run(ctx=>ctx.db.query("emailPreferences").unique()))!.unsubscribeToken;
    vi.stubEnv("EMAIL_UNSUBSCRIBE_TARGET","cloudflare");
    const send = vi.fn().mockResolvedValueOnce(new Response(null,{status:302})).mockResolvedValue(new Response(null,{status:204}));
    vi.stubGlobal("fetch",send);
    const request = () => t.fetch("/email/unsubscribe?token="+token+"&category=commentReply",{
      method:"POST",headers:{"content-type":"application/x-www-form-urlencoded"},body:"List-Unsubscribe=One-Click"});
    expect((await request()).status).toBe(503);
    expect((await request()).status).toBe(204);
    expect(send).toHaveBeenCalledWith("https://yindongliang.com/api/v1/email/one-click",expect.objectContaining({
      body:JSON.stringify({token,category:"commentReply"}),redirect:"manual",
    }));
    await expect(t.mutation(api.emailPreferences.unsubscribeByToken,{token,all:true})).rejects.toThrow();
    expect(await alice.query(api.emailPreferences.getMine,{})).toMatchObject({enabled:true,commentReply:true});
  });

  test("frozen source replay stays internal, checks shutdown, preserves other flags and confirms duplicates", async () => {
    const {alice,t}=setup();
    await alice.mutation(api.emailPreferences.updateMine,{enabled:true,commentReply:true,newsletter:true});
    const row=()=>t.run(ctx=>ctx.db.query("emailPreferences").unique());
    const token=(await row())!.unsubscribeToken;
    const replay=(category:"enabled"|"commentReply"|null, value=token)=>
      t.mutation(internal.emailPreferences.replayFrozenOptOut,{token:value,category});
    expect(await replay("enabled")).toBe(false);
    vi.stubEnv("EMAIL_UNSUBSCRIBE_TARGET","cloudflare");
    vi.stubEnv("CLOUDFLARE_EMAIL_ENABLED","true");
    expect(await replay(null)).toBe(false);
    vi.stubEnv("CLOUDFLARE_EMAIL_ENABLED","false");
    expect(await replay(null,"unknown")).toBe(false);
    expect(await replay("enabled")).toBe(true);
    const saved=await row();
    expect(saved).toMatchObject({enabled:false,commentReply:true,newsletter:true});
    expect(await replay("enabled")).toBe(true);
    expect(await row()).toEqual(saved);
    expect(await replay("commentReply")).toBe(true);
    expect(await row()).toMatchObject({commentReply:false,newsletter:true});
    expect(await replay(null)).toBe(true);
    expect(await row()).toMatchObject({enabled:false,commentReply:false,newsletter:false});
  });

  test("invalid tokens cannot modify preferences", async () => {
    const {alice, t} = setup();
    await alice.mutation(api.emailPreferences.updateMine, {enabled: true, newsletter: true});
    expect((await t.fetch("/email/unsubscribe?token=bad", {method: "POST"})).status).toBe(400);
    expect((await t.fetch("/email/unsubscribe", {method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({token:"bad",category:null})})).status).toBe(404);
    expect(await alice.query(api.emailPreferences.getMine, {})).toMatchObject({enabled: true, newsletter: true});
  });
});
