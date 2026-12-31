import {v} from "convex/values";
import {internal} from "./_generated/api";
import {env, internalAction, internalMutation, internalQuery, type QueryCtx} from "./_generated/server";
import {requireAdmissionOpen, requireSettlementOpen} from "./writeBarrier";

const host = "yindongliang.com";
const origin = "https://" + host;
const digest = /^[0-9a-f]{64}$/;
const state = (ctx: QueryCtx) => ctx.db.query("indexNow").withIndex("by_host", q => q.eq("host", host)).unique();

export const matches = internalQuery({
  args: {key: v.string()}, returns: v.boolean(),
  handler: async (ctx, {key}) => (await state(ctx))?.key === key,
});

export const status = internalQuery({
  args: {},
  returns: v.union(v.null(), v.object({status: v.string(), count: v.number(), pages: v.number(), updatedAt: v.number()})),
  handler: async ctx => {
    const row = await state(ctx);
    return row && {status: row.status, count: row.count, pages: JSON.parse(row.snapshot).length, updatedAt: row.updatedAt};
  },
});

// A single production checkpoint. Convex serializes competing claims. A dead
// action expires, and its late completion cannot replace a newer snapshot.
export const claim = internalMutation({
  args: {lease: v.string(), key: v.string(), snapshot: v.string()},
  returns: v.union(v.null(), v.object({key: v.string(), previous: v.union(v.string(), v.null())})),
  handler: async (ctx, {lease, key, snapshot}) => {
    await requireAdmissionOpen(ctx);
    const row = await state(ctx);
    const now = Date.now();
    if (row && row.expires > now) return null;
    const lock = {lease, expires: now + 120_000};
    if (row) {
      await ctx.db.patch("indexNow", row._id, lock);
      return {key: row.key, previous: row.snapshot};
    }
    // Preserve the initial baseline even if the first key check times out.
    await ctx.db.insert("indexNow", {host, key, snapshot, ...lock, status: "initializing", count: 0, updatedAt: now});
    return {key, previous: null};
  },
});

export const finish = internalMutation({
  args: {lease: v.string(), snapshot: v.union(v.string(), v.null()), status: v.string(), count: v.number()},
  returns: v.null(),
  handler: async (ctx, {lease, snapshot, status, count}) => {
    await requireSettlementOpen(ctx);
    const row = await state(ctx);
    if (!row || row.lease !== lease || row.expires <= Date.now()) throw new Error("IndexNow lease expired");
    await ctx.db.patch("indexNow", row._id, {
      ...(snapshot === null ? {} : {snapshot}), status, count, updatedAt: Date.now(), lease: "", expires: 0,
    });
    return null;
  },
});

function pages(text: string) {
  // A UTF-8 string keeps the checkpoint within the Convex document limit.
  if (new TextEncoder().encode(text).length > 900_000) throw new Error("Split IndexNow checkpoint before growing it further");
  const rows: unknown = JSON.parse(text);
  if (!Array.isArray(rows) || !rows.length) throw new Error("Missing IndexNow pages");
  const result = new Map<string,string>();
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 2) throw new Error("Invalid IndexNow entry");
    const [path, hash] = row;
    if (typeof path !== "string" || !path.startsWith("/") || !path.endsWith("/") ||
      new URL(path, origin).href !== origin + path || /[?#]/.test(path) || result.has(path) ||
      typeof hash !== "string" || !digest.test(hash)) throw new Error("Invalid IndexNow page");
    result.set(path, hash);
  }
  return result;
}

export function changedURLs(previous: string, current: string) {
  const before = pages(previous), after = pages(current);
  const paths = new Set([...before.keys(), ...after.keys()]);
  return [...paths].filter(path => before.get(path) !== after.get(path)).map(path => origin + path);
}

async function request(url: string, init: RequestInit = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  try {
    return await fetch(url, {...init, redirect: "error", signal: controller.signal});
  } finally {
    clearTimeout(timer);
  }
}

async function sealedFile(name: string, expected: string) {
  if (!digest.test(expected)) throw new Error("Missing release digest");
  const response = await request(origin + "/" + name + "?verify=" + crypto.randomUUID());
  if (response.status !== 200) throw new Error("Published file unavailable");
  const bytes = await response.arrayBuffer();
  const sum = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  if (Array.from(sum, b => b.toString(16).padStart(2, "0")).join("") !== expected) throw new Error("Production release changed");
  return new TextDecoder().decode(bytes);
}

export const publish = internalAction({
  args: {marker: v.string(), pages: v.string()},
  returns: v.string(),
  handler: async (ctx, args): Promise<string> => {
    if (env.CONVEX_CLOUD_URL !== "https://hushed-mallard-700.convex.cloud") throw new Error("Production only");
    const snapshot = await sealedFile("indexnow-pages.json", args.pages);
    const size = pages(snapshot).size;
    const lease = crypto.randomUUID();
    const current = async () => {
      const release = JSON.parse(await sealedFile("blog-release.json", args.marker));
      if (release.environment !== "production") throw new Error("Production only");
    };
    await current();
    const claim = await ctx.runMutation(internal.indexNow.claim, {
      key: crypto.randomUUID().replaceAll("-", ""), lease, snapshot,
    });
    if (!claim) throw new Error("Another IndexNow sync is active");
    let count = 0;
    let status = "verification-failed";
    try {
      const {key, previous} = claim;
      const urlList = previous === null ? [] : changedURLs(previous, snapshot);
      count = urlList.length;
      const keyLocation = origin + "/indexnow-" + key + ".txt";
      const proof = await request(keyLocation);
      if (proof.status !== 200 || await proof.text() !== key) throw new Error();
      status = "release-changed";
      await current();
      if (count) {
        // One atomic request for the whole delta. Never drop a partial batch.
        status = "batch-too-large";
        if (count > 10_000) throw new Error();
        status = "submission-failed";
        const response = await request("https://api.indexnow.org/indexnow", {
          method: "POST",
          headers: {"content-type": "application/json; charset=utf-8"},
          body: JSON.stringify({host, key, keyLocation, urlList}),
        });
        status = "HTTP " + response.status;
        if (response.status !== 200 && response.status !== 202) throw new Error();
        if (response.status === 202) status += " (key validation pending)";
      } else status = previous === null ? "baseline" : "unchanged";
    } catch {
      await ctx.runMutation(internal.indexNow.finish, {lease, snapshot: null, status, count});
      throw new Error("IndexNow: " + status);
    }
    await ctx.runMutation(internal.indexNow.finish, {lease, snapshot, status, count});
    return "IndexNow: " + status + ", " + count + " changed URLs, " + size + " public pages";
  },
});
