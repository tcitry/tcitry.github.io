import { jwtVerify } from "jose";
import { internal } from "./_generated/api";
import { env, httpAction } from "./_generated/server";

const privateHeaders = { "Cache-Control": "private, no-store" };

export const listMcpBookmarks = httpAction(async (ctx, request) => {
  const secret = env.MCP_BOOKMARKS_BRIDGE_SECRET;
  const clerkIssuer = process.env.CLERK_FRONTEND_API_URL;
  if (!secret || !/^[a-f0-9]{64}$/.test(secret) || !clerkIssuer) {
    return new Response(null, { status: 404, headers: privateHeaders });
  }

  const token = /^Bearer ([\w.-]{1,4096})$/.exec(request.headers.get("Authorization") ?? "")?.[1];
  if (!token) return new Response(null, { status: 401, headers: privateHeaders });

  const verified = await jwtVerify(token, new TextEncoder().encode(secret), {
    algorithms: ["HS256"],
    typ: "JWT",
    issuer: "tcitry-blog-mcp",
    audience: new URL("/mcp/bookmarks", env.CONVEX_SITE_URL).href,
    requiredClaims: ["sub", "iat", "exp"],
    maxTokenAge: 30,
    clockTolerance: 5,
  }).catch(() => null);
  const subject = verified?.payload.sub;
  if (!verified || !subject || !/^user_[a-zA-Z0-9]{1,128}$/.test(subject)) {
    return new Response(null, { status: 401, headers: privateHeaders });
  }

  const { cursor, limit } = verified.payload;
  if ((cursor !== null && (typeof cursor !== "string" || cursor.length < 1 || cursor.length > 2048))
    || typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 50) {
    return new Response(null, { status: 400, headers: privateHeaders });
  }

  const result = await ctx.runQuery(internal.reader.listLibraryForMcp, {
    owner: `${clerkIssuer}|${subject}`,
    paginationOpts: { cursor, numItems: limit },
  });
  return Response.json({
    bookmarks: result.page,
    nextCursor: result.isDone ? null : result.continueCursor,
  }, { headers: privateHeaders });
});
