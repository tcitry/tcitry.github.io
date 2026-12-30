import {env} from "./_generated/server";
import {DEFAULT_SITE_URL, siteUrl} from "./emailShared";
import type {EmailProvider, EmailResult} from "./emailProvider";

const unavailable = {status: "failed", reason: "unavailable"} as const;
const rejected = {status: "failed", reason: "rejected"} as const;

function singleAddress(value: string) {
  return value.length <= 320 && /^[^\s@,;<>":]+@[^\s@,;<>":]+\.[^\s@,;<>":]+$/.test(value);
}

function deliveryResult(body: unknown, to: string): EmailResult {
  if (!body || typeof body !== "object" || !("success" in body)) return unavailable;
  if (body.success === false) return rejected;
  if (body.success !== true || !("result" in body) || !body.result || typeof body.result !== "object") return unavailable;
  const result = body.result as Record<string, unknown>;
  const messageId = result.message_id;
  if (typeof messageId !== "string" || !messageId.trim() || messageId.length > 512 || /[\r\n]/.test(messageId)) return unavailable;

  // Only accept an unambiguous result for this one recipient.
  const groups = ["delivered", "queued", "permanent_bounces", "suppressed_recipients"] as const;
  let matched: typeof groups[number] | undefined;
  for (const group of groups) {
    const addresses = result[group];
    if (addresses === undefined) continue;
    if (!Array.isArray(addresses)) return unavailable;
    if (!addresses.length) continue;
    if (matched || addresses.length !== 1 || typeof addresses[0] !== "string" ||
        addresses[0].toLowerCase() !== to.toLowerCase()) return unavailable;
    matched = group;
  }
  switch (matched) {
    case "delivered": return {status: "sent", messageId};
    case "queued": return {status: "queued", messageId};
    case "permanent_bounces": return {status: "failed", reason: "permanent_bounce", messageId};
    case "suppressed_recipients": return {status: "failed", reason: "suppressed", messageId};
    default: return unavailable;
  }
}

export function cloudflareEmailProvider(): EmailProvider | null {
  if (env.CLOUDFLARE_EMAIL_ENABLED !== "true" || env.EMAIL_UNSUBSCRIBE_TARGET || siteUrl()!==DEFAULT_SITE_URL) return null;
  const account = env.CLOUDFLARE_EMAIL_ACCOUNT_ID;
  const token = env.CLOUDFLARE_EMAIL_API_TOKEN;
  const from = env.CLOUDFLARE_EMAIL_FROM;
  if (!account || !/^[a-f0-9]{32}$/i.test(account) || !token || /\s/.test(token) || !from || !singleAddress(from)) return null;

  return {
    async send({to, subject, text, html, headers}) {
      if (!singleAddress(to) || /[\r\n]/.test(subject)) return rejected;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 12_000);
      try {
        const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/email/sending/send`, {
          method: "POST",
          headers: {Authorization: `Bearer ${token}`, "Content-Type": "application/json"},
          redirect: "error",
          signal: controller.signal,
          body: JSON.stringify({
            from, to, subject, text, html,
            headers: {
              "List-Unsubscribe": headers["List-Unsubscribe"],
              "List-Unsubscribe-Post": headers["List-Unsubscribe-Post"],
            },
          }),
        });
        // Cloudflare 10205 can refer to a suppressed sender. Never disable a reader on an HTTP error.
        if (!response.ok) return [400, 401, 403, 422].includes(response.status) ? rejected : unavailable;
        return deliveryResult(await response.json(), to);
      } catch {
        // A timed-out request may already have been accepted. Do not retry or log the raw error.
        return unavailable;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
