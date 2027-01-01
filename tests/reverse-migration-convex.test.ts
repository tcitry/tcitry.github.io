/// <reference types="vite/client" />
import agentTest from "@convex-dev/agent/test";
import rateLimiterTest from "@convex-dev/rate-limiter/test";
import { convexTest } from "convex-test";
import { describe, expect, test } from "vitest";
import schema from "../convex/schema";
import { buildReverseMigrationPlan } from "../scripts/reverse-migration/reverse-diff.mjs";
import { verifyReverseMigration } from "../scripts/reverse-migration/reverse-verify.mjs";

const modules = import.meta.glob([
  "../convex/**/*.ts",
  "../convex/**/*.js",
  "!../convex/**/*.test.ts",
]);

function createIsolatedConvex() {
  const t = convexTest(schema, modules);
  agentTest.register(t);
  rateLimiterTest.register(t);
  return t;
}

function emptyD1Tables() {
  return {
    article_likes: [],
    assistant_conversations: [],
    assistant_runs: [],
    bookmarks: [],
    chat_directory: [],
    comment_images: [],
    comment_likes: [],
    comment_stats: [],
    comments: [],
    consultation_messages: [],
    consultation_threads: [],
    email_preferences: [],
    email_send_log: [],
    email_thread_throttle: [],
    email_unsubscribe_inbox: [],
    email_unsubscribe_progress: [],
    index_now: [],
    notifications: [],
    outbox: [],
    private_notes: [],
    reading_marks: [],
    reading_progress: [],
    text_annotations: [],
  };
}

const APP_TABLES = [
  "articleLikes",
  "assistantConversations",
  "assistantRuns",
  "bookmarks",
  "commentImages",
  "commentLikes",
  "commentStats",
  "comments",
  "consultationMessages",
  "consultationThreads",
  "emailPreferences",
  "emailSendLog",
  "emailThreadThrottle",
  "indexNow",
  "notifications",
  "privateNotes",
  "readingMarks",
  "readingProgress",
  "textAnnotations",
] as const;

type TableName = (typeof APP_TABLES)[number];

async function exportConvexSnapshot(
  t: ReturnType<typeof createIsolatedConvex>,
  idMapReverse: Map<string, string>,
) {
  const tables: Record<string, Array<Record<string, unknown>>> = {};
  await t.run(async (ctx) => {
    for (const table of APP_TABLES) {
      const docs = await ctx.db.query(table).collect();
      tables[table] = docs.map((d) => {
        const copy = { ...(d as Record<string, unknown>) };
        const rawId = String(copy._id);
        copy._id = idMapReverse.get(rawId) ?? rawId;
        for (const fk of ["parentId", "commentId", "threadId", "messageId", "conversationId", "notificationId"]) {
          if (typeof copy[fk] === "string") {
            copy[fk] = idMapReverse.get(copy[fk] as string) ?? copy[fk];
          }
        }
        if (Array.isArray(copy.imageIds)) {
          copy.imageIds = copy.imageIds.map((x) => (typeof x === "string" ? idMapReverse.get(x) ?? x : x));
        }
        return copy;
      });
    }
  });
  return { tables, agent: { messages: [] as Array<Record<string, unknown>> } };
}

function remapIds(table: TableName, doc: Record<string, unknown>, idMap: Map<string, string>) {
  const copy = { ...doc };
  delete copy._id;
  delete copy._creationTime;
  for (const fk of ["parentId", "commentId", "threadId", "messageId", "conversationId", "notificationId"]) {
    if (typeof copy[fk] === "string") {
      copy[fk] = idMap.get(copy[fk] as string) ?? copy[fk];
    }
  }
  if (Array.isArray(copy.imageIds)) {
    copy.imageIds = copy.imageIds.map((x) => (typeof x === "string" ? idMap.get(x) ?? x : x));
  }
  if (table === "indexNow") {
    copy.lease = "";
    copy.expires = 0;
  }
  return copy;
}

async function applyPlanToConvex(
  t: ReturnType<typeof createIsolatedConvex>,
  plan: ReturnType<typeof buildReverseMigrationPlan>,
  idMap: Map<string, string>,
  idMapReverse: Map<string, string>,
) {
  const order: TableName[] = [
    "indexNow",
    "comments",
    "commentImages",
    "commentLikes",
    "commentStats",
    "articleLikes",
    "bookmarks",
    "readingMarks",
    "readingProgress",
    "privateNotes",
    "textAnnotations",
    "consultationThreads",
    "consultationMessages",
    "notifications",
    "emailPreferences",
    "emailSendLog",
    "emailThreadThrottle",
    "assistantConversations",
    "assistantRuns",
  ];
  await t.run(async (ctx) => {
    // 1. Apply deletes first (child tables before parent tables).
    for (const table of [...order].reverse()) {
      const tblPlan = plan.tables[table];
      if (!tblPlan) continue;
      for (const del of tblPlan.deletes) {
        const mapped = idMap.get(del._id);
        if (mapped) {
          await ctx.db.delete(table, mapped as never);
          idMap.delete(del._id);
          idMapReverse.delete(mapped);
        }
      }
    }
    // 2. Apply inserts in FK order (pass 1 without self-refs, pass 2 patch parentId/imageIds if needed).
    for (const table of order) {
      const tblPlan = plan.tables[table];
      if (!tblPlan) continue;
      for (const doc of tblPlan.inserts) {
        const origId = String(doc._id);
        const payload = remapIds(table, doc, idMap);
        if (table === "comments") delete payload.imageIds;
        if (table === "commentImages") {
          const storageId = await ctx.storage.store(new Blob([new Uint8Array(Number(doc.size ?? 1))]));
          payload.storageId = storageId;
        }
        const newId = await ctx.db.insert(table, payload as never);
        idMap.set(origId, String(newId));
        idMapReverse.set(String(newId), origId);
      }
    }
    // 3. Patch imageIds on comments now that commentImages exist.
    for (const doc of plan.tables.comments?.inserts ?? []) {
      if (Array.isArray(doc.imageIds) && doc.imageIds.length) {
        const mappedComment = idMap.get(String(doc._id));
        const mappedImgs = doc.imageIds.map((i: string) => idMap.get(i)).filter(Boolean);
        if (mappedComment) {
          await ctx.db.patch("comments", mappedComment as never, { imageIds: mappedImgs } as never);
        }
      }
    }
    // 4. Apply updates.
    for (const table of order) {
      const tblPlan = plan.tables[table];
      if (!tblPlan) continue;
      for (const upd of tblPlan.updates) {
        const mapped = idMap.get(upd._id);
        if (!mapped) throw new Error(`Missing mapped ID for update ${table}:${upd._id}`);
        const patch = remapIds(table, upd.patch, idMap);
        await ctx.db.patch(table, mapped as never, patch as never);
      }
    }
  });
}

describe("reverse migration rehearsal against real convex/schema.ts", () => {
  test("Round 1: production-shape baseline with only indexNow status delta converges idempotently", async () => {
    const start = Date.now();
    const t = createIsolatedConvex();
    const idMap = new Map<string, string>();
    const idMapReverse = new Map<string, string>();
    const owner = "https://clerk.yindongliang.com|user_baseline";

    await t.run(async (ctx) => {
      const iId = await ctx.db.insert("indexNow", {
        host: "yindongliang.com",
        key: "k_prod_shape",
        snapshot: JSON.stringify([["/docs/", "a".repeat(64)]]),
        lease: "",
        expires: 0,
        status: "unchanged",
        count: 0,
        updatedAt: 1798705406741,
      });
      idMap.set("idx1", String(iId));
      idMapReverse.set(String(iId), "idx1");

      const cId = await ctx.db.insert("comments", {
        pathname: "/docs/",
        authorName: "Reader",
        body: "Existing comment",
        createdAt: 1795191085758,
        owner,
      });
      idMap.set("c1", String(cId));
      idMapReverse.set(String(cId), "c1");

      const epId = await ctx.db.insert("emailPreferences", {
        owner,
        enabled: true,
        commentReply: true,
        likes: false,
        newComment: false,
        newsletter: false,
        unsubscribeToken: "tok_existing",
        updatedAt: 1794916993679,
      });
      idMap.set("ep1", String(epId));
      idMapReverse.set(String(epId), "ep1");
    });

    const cfSnapshot = {
      d1: {
        tables: {
          ...emptyD1Tables(),
          index_now: [{
            id: "idx1",
            host: "yindongliang.com",
            key: "k_prod_shape",
            snapshot: JSON.stringify([["/docs/", "a".repeat(64)]]),
            lease: "cf-lease",
            expires: 1798784425649,
            status: "HTTP 429",
            count: 1,
            updated_at: 1798784306770,
          }],
          comments: [{
            id: "c1",
            pathname: "/docs/",
            author_name: "Reader",
            body: "Existing comment",
            created_at: 1795191085758,
            owner,
          }],
          email_preferences: [{
            id: "ep1",
            owner,
            enabled: 1,
            comment_reply: 1,
            likes: 0,
            new_comment: 0,
            newsletter: 0,
            unsubscribe_token: "tok_existing",
            updated_at: 1794916993679,
          }],
        },
      },
      r2: { attachments: [] },
      durableObjects: { chatSessions: [] },
    };

    const before = await exportConvexSnapshot(t, idMapReverse);
    const plan = buildReverseMigrationPlan({ cloudflareSnapshot: cfSnapshot, convexSnapshot: before });
    expect(plan.summary.inserts).toBe(0);
    expect(plan.summary.deletes).toBe(0);
    expect(plan.summary.updates).toBe(1);
    expect(plan.summary.skippedUnchanged).toBe(2);

    await applyPlanToConvex(t, plan, idMap, idMapReverse);
    const after = await exportConvexSnapshot(t, idMapReverse);
    const report = verifyReverseMigration({ cloudflareSnapshot: cfSnapshot, convexSnapshot: after });
    expect(report.ok).toBe(true);
    expect(report.unexplainedDifferences).toBe(0);

    // Idempotent second run produces zero writes.
    const secondPlan = buildReverseMigrationPlan({ cloudflareSnapshot: cfSnapshot, convexSnapshot: after });
    expect(secondPlan.summary.inserts + secondPlan.summary.updates + secondPlan.summary.deletes).toBe(0);
    expect(Date.now() - start).toBeLessThan(10_000);
  });

  test("Round 2: full synthetic post-cutover deltas apply cleanly with zero email replay and zero resurrected deletions", async () => {
    const t = createIsolatedConvex();
    const idMap = new Map<string, string>();
    const idMapReverse = new Map<string, string>();
    const owner = "https://clerk.yindongliang.com|user_delta";

    await t.run(async (ctx) => {
      const c1 = await ctx.db.insert("comments", {
        pathname: "/post/",
        authorName: "Alice",
        body: "Keep me",
        createdAt: 100,
        owner,
      });
      idMap.set("c1", String(c1));
      idMapReverse.set(String(c1), "c1");

      const c2 = await ctx.db.insert("comments", {
        pathname: "/post/",
        authorName: "Bob",
        body: "Will be deleted on CF",
        createdAt: 200,
        owner,
      });
      idMap.set("c2", String(c2));
      idMapReverse.set(String(c2), "c2");

      const ep = await ctx.db.insert("emailPreferences", {
        owner,
        enabled: true,
        commentReply: true,
        likes: false,
        newComment: false,
        newsletter: false,
        unsubscribeToken: "tok_delta",
        updatedAt: 100,
      });
      idMap.set("ep1", String(ep));
      idMapReverse.set(String(ep), "ep1");

      const convDel = await ctx.db.insert("assistantConversations", {
        owner,
        threadId: "th_del",
        title: "Deleted on CF",
        createdAt: 1,
        updatedAt: 2,
      });
      idMap.set("conv_del", String(convDel));
      idMapReverse.set(String(convDel), "conv_del");
    });

    const cfSnapshot = {
      d1: {
        tables: {
          ...emptyD1Tables(),
          comments: [
            { id: "c1", pathname: "/post/", author_name: "Alice", body: "Keep me", created_at: 100, owner, author_image_url: "https://example.test/avatar.png" },
            { id: "c2", pathname: "/post/", author_name: "Bob", body: "Will be deleted on CF", created_at: 200, owner, deleted_at: 500 },
            { id: "c3", pathname: "/post/", author_name: "Carol", body: "New comment", created_at: 600, owner, image_ids: '["img1"]' },
          ],
          comment_images: [
            { id: "img1", owner, storage_id: "cf_s1", object_key: "comments/img1.png", content_type: "image/png", size: 12, purpose: "comment", created_at: 600, comment_id: "c3" },
          ],
          comment_likes: [{ id: "cl1", comment_id: "c3", owner }],
          article_likes: [{ id: "al1", pathname: "/post/", owner, title: "Post", created_at: 610 }],
          bookmarks: [{ id: "bm1", pathname: "/post/", owner, title: "Post", updated_at: 620 }],
          reading_marks: [{ id: "rm1", pathname: "/post/", owner, title: "Post", status: "studied", updated_at: 630 }],
          reading_progress: [{ id: "rp1", pathname: "/post/", owner, title: "Post", progress: 0.9, updated_at: 640 }],
          consultation_threads: [{ id: "ct1", owner, title: "Consult", status: "waiting", created_at: 650, updated_at: 650, request_id: "req_c1" }],
          consultation_messages: [{ id: "cm1", thread_id: "ct1", sender: "member", content: "Question", created_at: 650, request_id: "req_m1", sender_identity: owner, image_ids: "[]" }],
          email_preferences: [{ id: "ep1", owner, enabled: 0, comment_reply: 0, likes: 0, new_comment: 0, newsletter: 0, unsubscribe_token: "tok_delta", updated_at: 700 }],
          email_unsubscribe_inbox: [{ seq: 1, token: "tok_delta", category: "commentReply", received_at: 701 }],
          email_unsubscribe_progress: [{ batch: 1, destination: "target", watermark: 0 }],
          notifications: [{ id: "n1", recipient: owner, kind: "comment_reply", created_at: 600, comment_id: "c3" }],
          outbox: [{ id: "ob1", kind: "email.comment_reply", status: "accepted" }],
          assistant_conversations: [{ id: "conv_del", owner, thread_id: "th_del", title: "Deleted on CF", created_at: 1, updated_at: 2 }],
          chat_directory: [{ conversation_id: "conv_del", version: 1, deleted_at: 550, purged_at: 555 }],
        },
      },
      r2: { attachments: [{ key: "comments/img1.png", size: 12 }] },
      durableObjects: { chatSessions: [] },
    };

    const before = await exportConvexSnapshot(t, idMapReverse);
    const plan = buildReverseMigrationPlan({ cloudflareSnapshot: cfSnapshot, convexSnapshot: before });
    expect(plan.blockedOutboxEntries).toHaveLength(1);
    expect(plan.unsubscribeInboxPending).toHaveLength(1);
    expect(plan.chatDeletions).toHaveLength(1);
    expect(plan.r2AttachmentsToUpload).toHaveLength(1);

    await applyPlanToConvex(t, plan, idMap, idMapReverse);
    const after = await exportConvexSnapshot(t, idMapReverse);

    // Zero emailSendLog rows created, deleted chat gone, deleted comment stays soft-deleted, unsub persisted.
    expect(after.tables.emailSendLog).toHaveLength(0);
    expect(after.tables.assistantConversations).toHaveLength(0);
    expect(after.tables.comments.find((c) => c._id === "c2")?.deletedAt).toBe(500);
    expect(after.tables.comments.find((c) => c._id === "c1")?.authorImageUrl).toBe("https://example.test/avatar.png");
    expect(after.tables.emailPreferences[0]?.enabled).toBe(false);
    expect(after.tables.commentImages).toHaveLength(1);
  });
});
