import {httpRouter} from "convex/server";
import {httpAction} from "./_generated/server";
import {internal} from "./_generated/api";
import {env} from "./_generated/server";
import {download, upload, uploadOptions} from "./commentImages";
import {parseOneClick} from "../src/lib/email-one-click";
import {DEFAULT_SITE_URL,siteUrl} from "./emailShared";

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
    const result = (status:number) => new Response(null,{status,headers:{"cache-control":"private, no-store"}});
    const input = await parseOneClick(request,true).catch(()=>null);
    if (!input) return result(400);
    const {token,category} = input;
    try {
      // Historical platform-domain headers cannot be rewritten. After the
      // freeze only relay this exact action to the dedicated target route.
      if (env.EMAIL_UNSUBSCRIBE_TARGET) {
        if (env.EMAIL_UNSUBSCRIBE_TARGET!=="cloudflare" || siteUrl()!==DEFAULT_SITE_URL) return result(503);
        const response = await fetch(DEFAULT_SITE_URL+"/api/v1/email/one-click",{
          method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(input),
          redirect:"manual",signal:AbortSignal.timeout(8000),
        });
        return result(response.status===204 ? 204 : 503);
      }
      const applied = await ctx.runMutation(internal.emailPreferences.unsubscribeByTokenInternal,
        category ? {token,category} : {token,all:true});
      return result(applied===null ? 404 : 204);
    } catch { return result(503); }
  }),
});

export default http;
