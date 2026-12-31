import {ConvexError, v} from "convex/values";
import {env, internalMutation, internalQuery, type MutationCtx, type QueryCtx} from "./_generated/server";

export const barrierModeValidator = v.union(
  v.literal("open"),
  v.literal("draining"),
  v.literal("sealed"),
);
export type BarrierMode = "open" | "draining" | "sealed";

const rank: Record<BarrierMode, number> = {open: 0, draining: 1, sealed: 2};

function envBarrierMode(): BarrierMode {
  const configured = env.MIGRATION_WRITE_MODE?.trim();
  if (configured === "sealed" || configured === "draining") return configured;
  return "open";
}

// Always query the singleton index inside the calling transaction so Convex's
// serializable OCC links every admission/settlement write to barrier changes.
export async function getBarrierMode(ctx: Pick<QueryCtx | MutationCtx, "db">): Promise<BarrierMode> {
  const row = await ctx.db.query("migrationBarrier")
    .withIndex("by_key", q => q.eq("key", "write_barrier"))
    .unique();
  const stored: BarrierMode = row?.mode ?? "open";
  const fromEnv = envBarrierMode();
  return rank[fromEnv] > rank[stored] ? fromEnv : stored;
}

export async function requireAdmissionOpen(ctx: MutationCtx): Promise<void> {
  const mode = await getBarrierMode(ctx);
  if (mode !== "open") {
    throw new ConvexError({
      code: "UNAVAILABLE",
      message: "站点正在维护切换，暂不接受写入，请稍后刷新重试。",
    });
  }
}

export async function requireSettlementOpen(ctx: MutationCtx): Promise<void> {
  const mode = await getBarrierMode(ctx);
  if (mode === "sealed") {
    throw new ConvexError({
      code: "UNAVAILABLE",
      message: "源端已封存，停止所有写入。",
    });
  }
}

export function requireSourceReadsOpen(): void {
  if (env.MIGRATION_SOURCE_READS_DISABLED === "true") {
    throw new ConvexError({
      code: "UNAVAILABLE",
      message: "站点已完成切换，请刷新页面。",
    });
  }
}

async function countInFlight(ctx: Pick<QueryCtx | MutationCtx, "db">) {
  const now = Date.now();
  let activeRuns = 0;
  for await (const run of ctx.db.query("assistantRuns")) {
    if (run.status === "queued" || run.status === "running") activeRuns++;
  }
  let pendingEmails = 0;
  for await (const log of ctx.db.query("emailSendLog")) {
    if (log.status === "pending") pendingEmails++;
  }
  let activeIndexNowLease = false;
  for await (const row of ctx.db.query("indexNow")) {
    if (row.expires > now) activeIndexNowLease = true;
  }
  return {activeRuns, pendingEmails, activeIndexNowLease};
}

export const status = internalQuery({
  args: {},
  returns: v.object({
    mode: barrierModeValidator,
    storedMode: barrierModeValidator,
    updatedAt: v.union(v.number(), v.null()),
    reason: v.union(v.string(), v.null()),
    activeRuns: v.number(),
    pendingEmails: v.number(),
    activeIndexNowLease: v.boolean(),
    emailUnsubscribeTarget: v.union(v.string(), v.null()),
    readsDisabled: v.boolean(),
  }),
  handler: async (ctx) => {
    const row = await ctx.db.query("migrationBarrier")
      .withIndex("by_key", q => q.eq("key", "write_barrier"))
      .unique();
    const storedMode: BarrierMode = row?.mode ?? "open";
    const fromEnv = envBarrierMode();
    const mode: BarrierMode = rank[fromEnv] > rank[storedMode] ? fromEnv : storedMode;
    const inFlight = await countInFlight(ctx);
    return {
      mode,
      storedMode,
      updatedAt: row?.updatedAt ?? null,
      reason: row?.reason ?? null,
      ...inFlight,
      emailUnsubscribeTarget: env.EMAIL_UNSUBSCRIBE_TARGET?.trim() || null,
      readsDisabled: env.MIGRATION_SOURCE_READS_DISABLED === "true",
    };
  },
});

export const setMode = internalMutation({
  args: {
    mode: barrierModeValidator,
    reason: v.optional(v.string()),
  },
  returns: v.object({
    mode: barrierModeValidator,
    previousMode: barrierModeValidator,
    updatedAt: v.number(),
  }),
  handler: async (ctx, args) => {
    const reason = args.reason?.trim();
    if (reason !== undefined && (reason.length > 200 || /[\u0000-\u001f\u007f]/u.test(reason))) {
      throw new ConvexError({code: "INVALID_ARGUMENT", message: "屏障原因格式无效。"});
    }
    const existing = await ctx.db.query("migrationBarrier")
      .withIndex("by_key", q => q.eq("key", "write_barrier"))
      .unique();
    const previousMode: BarrierMode = existing?.mode ?? "open";
    if (previousMode === "open" && args.mode === "sealed") {
      throw new ConvexError({
        code: "INVALID_ARGUMENT",
        message: "必须先进入 draining 排空在途任务，才能封存为 sealed。",
      });
    }
    if (args.mode === "sealed") {
      const inFlight = await countInFlight(ctx);
      if (inFlight.activeRuns > 0 || inFlight.pendingEmails > 0 || inFlight.activeIndexNowLease) {
        throw new ConvexError({
          code: "BUSY",
          message: "仍有在途任务未结清，禁止封存源端。",
        });
      }
    }
    if (previousMode === "sealed" && args.mode === "open" && env.EMAIL_UNSUBSCRIBE_TARGET?.trim()) {
      throw new ConvexError({
        code: "INVALID_ARGUMENT",
        message: "请先清除 EMAIL_UNSUBSCRIBE_TARGET 转交配置，再恢复源端写入。",
      });
    }
    const now = Date.now();
    if (existing) {
      await ctx.db.patch("migrationBarrier", existing._id, {
        mode: args.mode,
        updatedAt: now,
        ...(reason !== undefined ? {reason} : {}),
      });
    } else {
      await ctx.db.insert("migrationBarrier", {
        key: "write_barrier",
        mode: args.mode,
        updatedAt: now,
        ...(reason ? {reason} : {}),
      });
    }
    return {mode: args.mode, previousMode, updatedAt: now};
  },
});
