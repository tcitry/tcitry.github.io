import {cloudflareEmailProvider} from "./emailCloudflare";

// Single-recipient transactional mail. The adapter owns credentials and sender identity.
export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
  idempotencyKey: string;
  headers: {
    "List-Unsubscribe": string;
    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click";
  };
}

export type EmailResult =
  | {status: "sent" | "queued"; messageId?: string}
  | {status: "failed"; reason: "rejected" | "unavailable" | "permanent_bounce" | "suppressed" | "complaint"; messageId?: string};

export interface EmailProvider {
  send(message: EmailMessage): Promise<EmailResult>;
}

// Mutations check availability before scheduling. Only the action calls send().
export function getEmailProvider(): EmailProvider | null {
  return cloudflareEmailProvider();
}
