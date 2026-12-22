/// <reference types="vite/client" />
import {convexTest} from "convex-test";
import {afterEach, expect, test, vi} from "vitest";
import {internal} from "./_generated/api";
import {changedURLs} from "./indexNow";
import schema from "./schema";

const modules = import.meta.glob(["./**/*.ts", "./**/*.js", "!./**/*.test.ts"]);
const api = internal.indexNow;
const host = "https://yindongliang.com";
const a = "a".repeat(64), b = "b".repeat(64);
const original = JSON.stringify([["/old/", a], ["/keep/", a], ["/edit/", a]]);
const updated = JSON.stringify([["/new/", a], ["/keep/", a], ["/edit/", b]]);
const expected = [host + "/old/", host + "/edit/", host + "/new/"];
const hash = async (value: string) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))),
  byte => byte.toString(16).padStart(2, "0")).join("");
afterEach(() => {vi.unstubAllEnvs(); vi.unstubAllGlobals();});

test("only canonical same-host deltas, including moves and deletions", () => {
  expect(changedURLs(original, original)).toEqual([]);
  expect(changedURLs(original, updated)).toEqual(expected);
  for (const path of ["//example.org/", "/../", "/a?x/", "/a#x/", "/a/../b/", "/a\\b/"]) {
    expect(() => changedURLs(original, JSON.stringify([[path, a]]))).toThrow();
  }
  expect(() => changedURLs(original, "[]")).toThrow();
});

test("only the active lease can advance the checkpoint and HTTP only confirms an exact key", async () => {
  const t = convexTest(schema, modules);
  const args = {lease: "one", key: a.slice(0,32), snapshot: original};
  expect(await t.mutation(api.claim, args)).toMatchObject({previous: null});
  expect(await t.mutation(api.claim, {...args, lease: "two"})).toBeNull();
  await expect(t.mutation(api.finish, {lease:"other", status:"bad", count:1, snapshot: updated})).rejects.toThrow();
  const response = await t.fetch("/indexnow/verify", {method:"POST", body:args.key});
  expect(response.status).toBe(204);
  expect(await response.text()).toBe("");
  expect((await t.fetch("/indexnow/verify", {method:"POST", body:b.slice(0,32)})).status).toBe(404);
});

test("preview, stale release and failed ownership checks never submit URLs", async () => {
  const t = convexTest(schema, modules);
  const marker = JSON.stringify({environment:"production"});
  const args = {marker:await hash(marker), pages:await hash(original)};
  let calls = 0;
  vi.stubGlobal("fetch", async (url: string) => {
    calls++;
    if (url.includes("blog-release")) return new Response(marker);
    if (url.includes("indexnow-pages")) return new Response(original);
    return new Response("wrong key");
  });
  vi.stubEnv("CONVEX_CLOUD_URL", "https://preview.convex.cloud");
  await expect(t.action(api.publish, args)).rejects.toThrow("Production only");
  expect(calls).toBe(0);
  vi.stubEnv("CONVEX_CLOUD_URL", "https://hushed-mallard-700.convex.cloud");
  await expect(t.action(api.publish, {...args, marker:a})).rejects.toThrow("release changed");
  expect(await t.query(api.status, {})).toBeNull();
  await expect(t.action(api.publish, args)).rejects.toThrow("verification-failed");
  expect(await t.query(api.status, {})).toMatchObject({status:"verification-failed"});
});

test.each([200,202])("first run is quiet, failed batch retries on next publish, HTTP %i is not repeated", async code => {
  const t = convexTest(schema, modules);
  const marker = JSON.stringify({environment:"production"});
  let live = original;
  const deliveries: string[][] = [];
  vi.stubEnv("CONVEX_CLOUD_URL", "https://hushed-mallard-700.convex.cloud");
  vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
    if (url.startsWith(host+"/blog-release.json?")) return new Response(marker);
    if (url.startsWith(host+"/indexnow-pages.json?")) return new Response(live);
    const proof = /indexnow-([a-f0-9]{32})\.txt$/.exec(url);
    if (proof) return new Response(proof[1]);
    expect(url).toBe("https://api.indexnow.org/indexnow");
    expect(options.method).toBe("POST");
    const data = JSON.parse(String(options.body));
    expect(data.keyLocation).toBe(host+"/indexnow-"+data.key+".txt");
    expect(data.host).toBe("yindongliang.com");
    deliveries.push(data.urlList);
    return new Response(null,{status:deliveries.length===1?429:code});
  });
  const publish = async () => t.action(api.publish, {marker:await hash(marker),pages:await hash(live)});
  expect(await publish()).toContain("baseline");
  expect(deliveries).toHaveLength(0);
  live = updated;
  await expect(publish()).rejects.toThrow("HTTP 429");
  expect(await publish()).toContain("HTTP "+code);
  expect(await publish()).toContain("unchanged");
  expect(deliveries).toEqual([expected,expected]);
});

test("release hook binds fresh signatures to both digests and never accepts caller URLs", async () => {
  const t = convexTest(schema, modules);
  const marker = JSON.stringify({environment:"production"});
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(a), {name:"HMAC", hash:"SHA-256"}, false, ["sign"]);
  const release = async (time: number, tamper = false) => {
    const signed = [time, await hash(marker), await hash(original)].join(":");
    const bytes = await crypto.subtle.sign("HMAC", key, encoder.encode(signed));
    const signature = Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
    return t.fetch("/indexnow/release", {method:"POST", headers:{
      "x-indexnow-release": tamper ? signed.replace(await hash(original), b) : signed,
      "x-indexnow-signature": signature,
    }});
  };
  vi.stubEnv("CONVEX_CLOUD_URL", "https://hushed-mallard-700.convex.cloud");
  vi.stubEnv("INDEXNOW_RELEASE_SECRET", "");
  expect((await release(Date.now())).status).toBe(403);
  vi.stubEnv("INDEXNOW_RELEASE_SECRET", a);
  expect((await release(Date.now() - 120_000)).status).toBe(403);
  expect((await release(Date.now(), true)).status).toBe(403);
  expect((await t.fetch("/indexnow/release", {method:"POST", body:"https://example.org/"})).status).toBe(403);
  expect(await t.query(api.status, {})).toBeNull();
  vi.stubGlobal("fetch", async (url: string) => {
    if (url.startsWith(host+"/blog-release.json?")) return new Response(marker);
    if (url.startsWith(host+"/indexnow-pages.json?")) return new Response(original);
    return new Response(url.match(/indexnow-([a-f0-9]{32})\.txt$/)![1]);
  });
  const response = await release(Date.now());
  expect(response.status).toBe(200);
  expect(await response.text()).toContain("IndexNow: baseline");
});
