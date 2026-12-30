import {EMAIL_PRODUCTION_DEPLOYMENT} from "./emailShared";
import {afterEach, beforeEach, describe, expect, test, vi} from "vitest";
import {getEmailProvider, type EmailMessage} from "./emailProvider";

const account = "a".repeat(32);
const from = "notify@example.test";
const message: EmailMessage = {
  to: "reader@example.test", subject: "评论回复", text: "Reply", html: "<p>Reply</p>",
  idempotencyKey: "local-only",
  headers: {"List-Unsubscribe": "<https://example.test/email/unsubscribe?token=example>", "List-Unsubscribe-Post": "List-Unsubscribe=One-Click"},
};
const request = vi.fn<typeof fetch>();
const messageId = "<id@example.test>";
const response = (result: Record<string, unknown>) => Response.json({success: true, result: {message_id: messageId, ...result}});

beforeEach(() => {
  vi.stubEnv("CONVEX_CLOUD_URL", EMAIL_PRODUCTION_DEPLOYMENT);
  vi.stubEnv("CLOUDFLARE_EMAIL_ENABLED", "true");
  vi.stubEnv("CLOUDFLARE_EMAIL_ACCOUNT_ID", account);
  vi.stubEnv("CLOUDFLARE_EMAIL_API_TOKEN", "test-token");
  vi.stubEnv("CLOUDFLARE_EMAIL_FROM", from);
  vi.stubGlobal("fetch", request.mockReset());
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("Cloudflare Email Sending", () => {
  test("development and a retired writer cannot send, even if credentials and switch are present", () => {
    vi.stubEnv("CONVEX_CLOUD_URL", "https://example.convex.cloud");
    expect(getEmailProvider()).toBeNull();
    vi.stubEnv("CONVEX_CLOUD_URL", EMAIL_PRODUCTION_DEPLOYMENT);
    vi.stubEnv("EMAIL_UNSUBSCRIBE_TARGET", "cloudflare");
    expect(getEmailProvider()).toBeNull();
  });
  test.each([
    ["ENABLED", undefined], ["ENABLED", "false"], ["ENABLED", "1"], ["ENABLED", "TRUE"],
    ["ACCOUNT_ID", undefined], ["ACCOUNT_ID", "../other"], ["API_TOKEN", undefined], ["API_TOKEN", " "],
    ["FROM", undefined], ["FROM", "Name <sender@example.test>"], ["FROM", from + "\r\nBcc: " + message.to],
  ])("stays off for invalid or missing %s (%s), even with general credentials", (key, value) => {
    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", account);
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "other-token");
    vi.stubEnv(`CLOUDFLARE_EMAIL_${key}`, value);
    expect(getEmailProvider()).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  test("sends one recipient and both unsubscribe headers, keeping internal keys local", async () => {
    request.mockResolvedValueOnce(response({delivered: [message.to.toUpperCase()], queued: [], permanent_bounces: [], suppressed_recipients: []}));
    const provider = getEmailProvider()!;
    expect(request).not.toHaveBeenCalled();
    expect(await provider.send(message)).toEqual({status: "sent", messageId});
    expect(request).toHaveBeenCalledTimes(1);
    const [url, init] = request.mock.calls[0];
    expect(url).toBe(`https://api.cloudflare.com/client/v4/accounts/${account}/email/sending/send`);
    expect(init).toMatchObject({method: "POST", redirect: "error", headers: {Authorization: "Bearer test-token", "Content-Type": "application/json"}});
    expect(JSON.parse(String(init?.body))).toEqual({
      from, to: message.to, subject: message.subject, html: message.html, text: message.text, headers: message.headers,
    });
  });

  test("rejects multiple recipients before dispatch", async () => {
    expect(await getEmailProvider()!.send({...message, to: "one@example.test,two@example.test"})).toEqual({status: "failed", reason: "rejected"});
    expect(request).not.toHaveBeenCalled();
  });

  test.each([
    ["queued", {status: "queued", messageId}],
    ["permanent_bounces", {status: "failed", reason: "permanent_bounce", messageId}],
    ["suppressed_recipients", {status: "failed", reason: "suppressed", messageId}],
  ] as const)("maps %s for this reader", async (group, expected) => {
    request.mockResolvedValueOnce(response({[group]: [message.to]}));
    expect(await getEmailProvider()!.send(message)).toEqual(expected);
  });

  test.each([
    [() => Response.json({success: false, result: {delivered: [message.to]}}), "rejected"],
    [() => Response.json({errors: [{code: 10205}]}, {status: 400}), "rejected"],
    [() => new Response(null, {status: 409}), "unavailable"],
    [() => new Response(null, {status: 429}), "unavailable"],
    [() => new Response(null, {status: 503}), "unavailable"],
    [() => new Response("invalid JSON"), "unavailable"],
    [() => response({delivered: [message.to], message_id: null}), "unavailable"],
    [() => response({queued: [], delivered: []}), "unavailable"],
    [() => response({delivered: [message.to], permanent_bounces: [message.to]}), "unavailable"],
    [() => response({suppressed_recipients: ["other@example.test"]}), "unavailable"],
  ] as const)("fails closed for error or ambiguous response %#", async (createResponse, reason) => {
    request.mockResolvedValueOnce(createResponse());
    expect(await getEmailProvider()!.send(message)).toEqual({status: "failed", reason});
    expect(request).toHaveBeenCalledTimes(1);
  });

  test("aborts slow requests without leaking errors or retrying", async () => {
    vi.useFakeTimers();
    request.mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("secret response")));
    }));
    const result = getEmailProvider()!.send(message);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(await result).toEqual({status: "failed", reason: "unavailable"});
    expect(request).toHaveBeenCalledTimes(1);
  });
});
