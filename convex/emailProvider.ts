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

// No outbound mail until an adapter is explicitly installed. Keep this lookup
// synchronous and side-effect free so mutations can avoid scheduling work.
export function getEmailProvider(): EmailProvider | null {
  return null;
}
