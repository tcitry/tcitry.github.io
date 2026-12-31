/// <reference types="vite/client" />
import agentTest from "@convex-dev/agent/test";
import rateLimiterTest from "@convex-dev/rate-limiter/test";
import {convexTest} from "convex-test";
import process from "node:process";
import {afterEach, beforeEach, describe, expect, test, vi} from "vitest";
import {api, internal} from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob(["./**/*.ts", "./**/*.js", "!./**/*.test.ts"]);

const USER = {
  subject: "user_barrier_1",
  issuer: "https://clerk.example.invalid",
  tokenIdentifier: "https://clerk.example.invalid|user_barrier_1",
  preferredUsername: "barrier_user",
  email: "barrier@example.invalid",
  emailVerified: true,
};

function setup() {
  const t = convexTest(schema, modules);
  agentTest.register(t);
  rateLimiterTest.register(t);
  return t;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  delete process.env.MIGRATION_WRITE_MODE;
  delete process.env.MIGRATION_SOURCE_READS_DISABLED;
  delete process.env.EMAIL_UNSUBSCRIBE_TARGET;
  delete process.env.CLOUDFLARE_EMAIL_ENABLED;
});

describe("source transactional write barrier", () => {
  test("enforces open -> draining -> sealed -> open, blocks new admissions, allows in-flight settlement during draining, and blocks everything once sealed", async () => {
    const t = setup();
    const asUser = t.withIdentity(USER);

    const initial = await t.query(internal.writeBarrier.status, {});
    expect(initial.mode).toBe("open");
    expect(initial.activeRuns).toBe(0);
    expect(initial.pendingEmails).toBe(0);
    expect(initial.activeIndexNowLease).toBe(false);

    // Seed normal writes while open.
    await asUser.mutation(api.reader.setBookmark, {
      pathname: "/posts/barrier/",
      title: "Barrier Test",
      bookmarked: true,
    });
    const commentId = await asUser.mutation(api.comments.add, {
      pathname: "/posts/barrier/",
      body: "Initial comment",
    });
    const convId = await asUser.mutation(api.assistant.createConversation, {});
    const runId = await asUser.mutation(api.assistant.sendMessage, {
      conversationId: convId,
      prompt: "In-flight prompt before freeze",
      requestId: "req-barrier-in-flight-001",
    });
    const claimed = await t.mutation(internal.indexNow.claim, {
      lease: "lease-1",
      key: "a".repeat(32),
      snapshot: JSON.stringify([["/", "b".repeat(64)]]),
    });
    expect(claimed).not.toBeNull();

    // Direct open -> sealed is prohibited.
    await expect(t.mutation(internal.writeBarrier.setMode, {mode: "sealed"}))
      .rejects.toThrow(/draining/);

    // Transition open -> draining.
    const draining = await t.mutation(internal.writeBarrier.setMode, {
      mode: "draining",
      reason: "cutover rehearsal",
    });
    expect(draining.previousMode).toBe("open");
    expect(draining.mode).toBe("draining");

    // Old clients attempting new writes are rejected in-transaction across all write surfaces.
    await expect(asUser.mutation(api.reader.setBookmark, {
      pathname: "/posts/late/", title: "Late", bookmarked: true,
    })).rejects.toThrow(/维护切换/);
    await expect(asUser.mutation(api.reader.setReadingMark, {
      pathname: "/posts/barrier/", title: "Barrier Test", status: "read",
    })).rejects.toThrow(/维护切换/);
    await expect(asUser.mutation(api.comments.add, {
      pathname: "/posts/barrier/", body: "Late comment",
    })).rejects.toThrow(/维护切换/);
    await expect(asUser.mutation(api.comments.setLike, {
      pathname: "/posts/barrier/", liked: true,
    })).rejects.toThrow(/维护切换/);
    await expect(asUser.mutation(api.comments.remove, {id: commentId}))
      .rejects.toThrow(/维护切换/);
    await expect(asUser.mutation(api.assistant.createConversation, {}))
      .rejects.toThrow(/维护切换/);
    await expect(asUser.mutation(api.assistant.sendMessage, {
      conversationId: convId, prompt: "Late question", requestId: "req-barrier-late-002",
    })).rejects.toThrow(/维护切换/);
    await expect(asUser.mutation(api.emailPreferences.updateMine, {enabled: true}))
      .rejects.toThrow(/维护切换/);
    await expect(t.mutation(internal.indexNow.claim, {
      lease: "lease-2", key: "c".repeat(32), snapshot: JSON.stringify([["/", "d".repeat(64)]]),
    })).rejects.toThrow(/维护切换/);
    await expect(t.mutation(internal.giscusImport.importBatch, {
      rows: [], importSource: "giscus",
    })).rejects.toThrow(/维护切换/);

    // Reads still work during draining.
    const page = await asUser.query(api.reader.getPage, {pathname: "/posts/barrier/"});
    expect(page.bookmarked).toBe(true);

    // Sealing is blocked while active runs and IndexNow lease remain unsettled.
    const midStatus = await t.query(internal.writeBarrier.status, {});
    expect(midStatus.activeRuns).toBe(1);
    expect(midStatus.activeIndexNowLease).toBe(true);
    await expect(t.mutation(internal.writeBarrier.setMode, {mode: "sealed"}))
      .rejects.toThrow(/在途任务/);

    // In-flight settlement IS allowed during draining.
    const started = await t.mutation(internal.assistant.start, {runId});
    expect(started).not.toBeNull();
    expect(await t.mutation(internal.assistant.setPhase, {runId, phase: "writing"})).toBe(true);
    await t.mutation(internal.assistant.finish, {runId, failed: false, noSources: true});
    await t.mutation(internal.indexNow.finish, {
      lease: "lease-1",
      snapshot: null,
      status: "unchanged",
      count: 0,
    });

    // Now all in-flight tasks are settled -> sealing succeeds.
    const sealed = await t.mutation(internal.writeBarrier.setMode, {
      mode: "sealed",
      reason: "s1 cutoff",
    });
    expect(sealed.previousMode).toBe("draining");
    expect(sealed.mode).toBe("sealed");

    // Once sealed, even settlement mutations are rejected.
    await expect(t.mutation(internal.assistant.finish, {runId, failed: true}))
      .rejects.toThrow(/已封存/);
    await expect(t.mutation(internal.indexNow.finish, {
      lease: "lease-1", snapshot: null, status: "late", count: 0,
    })).rejects.toThrow(/已封存/);

    // Frozen opt-out replay (A-path rollback) works while sealed when relay is active.
    const prefs = await t.run(async ctx => ctx.db.query("emailPreferences").first());
    expect(prefs).not.toBeNull();
    await t.run(async ctx => {
      await ctx.db.patch("emailPreferences", prefs!._id, {enabled: true, commentReply: true});
    });
    process.env.EMAIL_UNSUBSCRIBE_TARGET = "cloudflare";
    process.env.CLOUDFLARE_EMAIL_ENABLED = "false";
    const replayed = await t.mutation(internal.emailPreferences.replayFrozenOptOut, {
      token: prefs!.unsubscribeToken,
      category: "commentReply",
    });
    expect(replayed).toBe(true);
    const updatedPrefs = await t.run(async ctx => ctx.db.get("emailPreferences", prefs!._id));
    expect(updatedPrefs?.commentReply).toBe(false);

    // Reopening from sealed is blocked while EMAIL_UNSUBSCRIBE_TARGET is still active.
    await expect(t.mutation(internal.writeBarrier.setMode, {mode: "open"}))
      .rejects.toThrow(/EMAIL_UNSUBSCRIBE_TARGET/);

    // Clearing relay allows A-path reopen.
    delete process.env.EMAIL_UNSUBSCRIBE_TARGET;
    const reopened = await t.mutation(internal.writeBarrier.setMode, {mode: "open", reason: "rollback A"});
    expect(reopened.mode).toBe("open");

    // Normal writes succeed again after reopen.
    expect(await asUser.mutation(api.reader.setBookmark, {
      pathname: "/posts/reopened/", title: "Reopened", bookmarked: true,
    })).toBe(true);
  });

  test("blocks stale private reads after cutover when MIGRATION_SOURCE_READS_DISABLED=true", async () => {
    const t = setup();
    const asUser = t.withIdentity(USER);
    process.env.MIGRATION_SOURCE_READS_DISABLED = "true";

    await expect(asUser.query(api.reader.getPage, {pathname: "/posts/barrier/"}))
      .rejects.toThrow(/已完成切换/);
    await expect(asUser.query(api.comments.list, {
      pathname: "/posts/barrier/", paginationOpts: {cursor: null, numItems: 10},
    })).rejects.toThrow(/已完成切换/);
    await expect(asUser.query(api.notifications.unreadCount, {}))
      .rejects.toThrow(/已完成切换/);
    await expect(asUser.query(api.assistant.listConversations, {
      paginationOpts: {cursor: null, numItems: 10},
    })).rejects.toThrow(/已完成切换/);
    await expect(asUser.query(api.emailPreferences.getMine, {}))
      .rejects.toThrow(/已完成切换/);
  });
});
