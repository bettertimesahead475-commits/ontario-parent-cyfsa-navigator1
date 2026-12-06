// Admin alerts reuse the Cloudflare transactional sender already in the repo (functions/api/_mailer.ts):
// Gmail API users.messages.send over fetch, with an OAuth refresh token that has the gmail.send scope.
// No new provider, no new cost. A send failure returns false, so the caller leaves the message unprocessed.
import { gmailMailer, type TransactionalEmailEnv } from "../../functions/api/_mailer";
import type { AlertPort } from "./types";

export interface MailConfig {
  senderAddress?: string;
  clientId?: string;
  clientSecret?: string;
  refreshToken?: string;
  to: string;
}

export function createAlertPort(cfg: MailConfig, fetchFn: typeof fetch = fetch): AlertPort {
  const env: TransactionalEmailEnv = {
    TRANSACTIONAL_EMAIL_ENABLED: "true",
    GMAIL_SENDER_ADDRESS: cfg.senderAddress,
    GMAIL_OAUTH_CLIENT_ID: cfg.clientId,
    GMAIL_OAUTH_CLIENT_SECRET: cfg.clientSecret,
    GMAIL_OAUTH_REFRESH_TOKEN: cfg.refreshToken,
  };
  const mailer = gmailMailer(env, fetchFn);
  return {
    async send(subject, text) {
      try {
        await mailer.send({ to: cfg.to, subject, text });
        return true;
      } catch (err) {
        const code = (err as { code?: string } | null)?.code || (err instanceof Error ? err.name : "unknown");
        console.error("[payment-check alert] send failed", code, subject);
        return false;
      }
    },
  };
}
