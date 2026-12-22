import {httpRouter} from "convex/server";
import {httpAction} from "./_generated/server";
import {internal} from "./_generated/api";
import {env} from "./_generated/server";
import {download, upload, uploadOptions} from "./commentImages";
import {verifySvixSignature} from "./emailWebhook";

const http = httpRouter();
// The build credential can deploy but cannot run arbitrary internal actions.
// Authorize only this pair of sealed digests for a short time. The action
// independently verifies both files against the live production domain.
http.route({
  path: "/indexnow/release",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const secret = env.INDEXNOW_RELEASE_SECRET;
    const deny = () => new Response(null, {status: 403});
    const signed = request.headers.get("x-indexnow-release") ?? "";
    const signature = request.headers.get("x-indexnow-signature") ?? "";
    if (!secret || !/^[a-f0-9]{64}$/.test(secret) || !/^[a-f0-9]{64}$/.test(signature) ||
      !/^[0-9]{13}:[a-f0-9]{64}:[a-f0-9]{64}$/.test(signed)) return deny();
    const [time, marker, pages] = signed.split(":");
    if (Math.abs(Date.now() - Number(time)) > 60_000) return deny();
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey("raw", encoder.encode(secret), {name:"HMAC", hash:"SHA-256"}, false, ["verify"]);
    const bytes = Uint8Array.from(signature.match(/../g)!, pair => parseInt(pair, 16));
    if (!await crypto.subtle.verify("HMAC", key, bytes, encoder.encode(signed))) return deny();
    const result = await ctx.runAction(internal.indexNow.publish, {marker, pages});
    return new Response(result, {headers: {"cache-control": "no-store"}});
  }),
});

// This endpoint verifies a candidate only. It cannot return the stored key or submit URLs.
http.route({
  path: "/indexnow/verify",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const key = await request.text();
    const valid = /^[a-f0-9]{32}$/.test(key) && await ctx.runQuery(internal.indexNow.matches, {key});
    return new Response(null, {status: valid ? 204 : 404});
  }),
});
http.route({path: "/comment-images/upload", method: "POST", handler: upload});
http.route({path: "/comment-images/upload", method: "OPTIONS", handler: uploadOptions});
http.route({path: "/comment-images/file", method: "GET", handler: download});
http.route({path: "/comment-images/file", method: "OPTIONS", handler: uploadOptions});

http.route({
  path: "/email/unsubscribe",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const url = new URL(request.url);
    const token = url.searchParams.get("token")?.trim();
    if (!token) return new Response("Missing token", {status: 400});
    const category = url.searchParams.get("category");
    const body = await request.text();
    const oneClick = body.includes("List-Unsubscribe=One-Click");
    if (!oneClick && body.trim()) return new Response("Unsupported body", {status: 400});
    try {
      if (category === "commentReply" || category === "likes" || category === "newComment" || category === "newsletter") {
        await ctx.runMutation(internal.emailPreferences.unsubscribeByTokenInternal, {token, category});
      } else {
        await ctx.runMutation(internal.emailPreferences.unsubscribeByTokenInternal, {token, all: true});
      }
      return new Response(null, {status: 204});
    } catch {
      return new Response("Invalid token", {status: 404});
    }
  }),
});

http.route({
  path: "/resend/webhook",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const secret = env.RESEND_WEBHOOK_SECRET?.trim();
    if (!secret) return new Response("Webhook not configured", {status: 503});
    const payload = await request.text();
    const id = request.headers.get("svix-id") ?? "";
    const timestamp = request.headers.get("svix-timestamp") ?? "";
    const signature = request.headers.get("svix-signature") ?? "";
    if (!id || !timestamp || !signature) return new Response("Missing signature headers", {status: 400});
    const valid = await verifySvixSignature(secret, payload, {id, timestamp, signature});
    if (!valid) return new Response("Invalid signature", {status: 401});
    let event: unknown;
    try { event = JSON.parse(payload); } catch { return new Response("Invalid JSON", {status: 400}); }
    if (!event || typeof event !== "object") return new Response("Invalid event", {status: 400});
    const record = event as {type?: unknown; data?: unknown};
    if (typeof record.type !== "string") return new Response("Missing type", {status: 400});
    const data = record.data;
    const contact = data && typeof data === "object" ? data as {
      to?: unknown;
      email?: unknown;
      id?: unknown;
      unsubscribed?: unknown;
      audience_id?: unknown;
    } : null;
    const email = contact && Array.isArray(contact.to)
      ? String(contact.to[0] ?? "")
      : contact && typeof contact.email === "string"
        ? contact.email
        : "";
    const contactId = contact && typeof contact.id === "string" ? contact.id : undefined;
    const unsubscribed = contact && typeof contact.unsubscribed === "boolean" ? contact.unsubscribed : undefined;
    const audienceId = contact && typeof contact.audience_id === "string" ? contact.audience_id : undefined;
    await ctx.runMutation(internal.emailWebhook.handleResendEvent, {
      type: record.type,
      email: email || undefined,
      createdAt: Date.now(),
      contactId,
      unsubscribed,
      audienceId,
    });
    return new Response(null, {status: 204});
  }),
});

export default http;
