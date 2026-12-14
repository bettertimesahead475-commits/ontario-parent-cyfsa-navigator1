// Cloudflare Cron Trigger replacing vercel.json's "/api/admin/check-payments" (*/2 * * * *).
// Cron-only: this Worker has no public HTTP route, so the scan cannot be triggered from the internet.
import { CONTACT_EMAIL } from "../../functions/api/_payment-email";
import { decodeBase64UrlToUtf8, fetchAccessToken, createGmailPort } from "./gmail";
import { createAlertPort } from "./mail";
import { scanForPayments } from "./payment-scan";
import { createSupabaseApprovalDb, createSupabasePaymentDb } from "./supabase";
import { appendAudit, safeSegment, type AdminStoreEnv } from "../../functions/api/_admin-store";
import { refundedReferences } from "../../functions/api/_customer-payments";
import { gmailMailer, isValidRecipient, recipientAllowed } from "../../functions/api/_mailer";
import { renderTransactionalEmail } from "../../functions/api/_email-templates";
import { LIMITS } from "../../functions/api/_paid-credit-reservation";
import type { AutoApprovePort } from "./types";

export interface Env {
  // One Google OAuth client (free) shared by both grants below.
  GMAIL_OAUTH_CLIENT_ID: string;
  GMAIL_OAUTH_CLIENT_SECRET: string;
  // Read grant (gmail.modify): scans the inbox and applies the processed label.
  GMAIL_REFRESH_TOKEN: string;
  // Send grant (gmail.send): admin alerts, same token the transactional outbox uses.
  GMAIL_OAUTH_REFRESH_TOKEN: string;
  GMAIL_SENDER_ADDRESS: string;
  SUPABASE_URL: string;
  SUPABASE_SERVICE_ROLE_KEY: string;
  ADMIN_ALERT_EMAIL?: string;
  // "true" turns on automatic approval of verified Interac Autodeposit emails. Anything else keeps alert-only mode.
  AUTO_APPROVE_ENABLED?: string;
  // Optional: comma-separated addresses or "@domain" entries the customer emails may go to (for a first live test).
  TRANSACTIONAL_EMAIL_ALLOWLIST?: string;
  TRANSACTIONAL_EMAIL_REPLY_TO?: string;
}

export function createAutoApprovePort(env: Env, fetchFn: typeof fetch = fetch): AutoApprovePort {
  const creds = { url: env.SUPABASE_URL, serviceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY };
  // The audit trail and refund history live in the same Supabase project the site uses (admin-store reads STAGING_*).
  const store: AdminStoreEnv = { STAGING_SUPABASE_URL: env.SUPABASE_URL, STAGING_SUPABASE_SERVICE_ROLE_KEY: env.SUPABASE_SERVICE_ROLE_KEY };
  const mailEnv = {
    TRANSACTIONAL_EMAIL_ENABLED: "true",
    TRANSACTIONAL_EMAIL_ALLOWLIST: env.TRANSACTIONAL_EMAIL_ALLOWLIST,
    TRANSACTIONAL_EMAIL_REPLY_TO: env.TRANSACTIONAL_EMAIL_REPLY_TO,
    GMAIL_SENDER_ADDRESS: env.GMAIL_SENDER_ADDRESS,
    GMAIL_OAUTH_CLIENT_ID: env.GMAIL_OAUTH_CLIENT_ID,
    GMAIL_OAUTH_CLIENT_SECRET: env.GMAIL_OAUTH_CLIENT_SECRET,
    GMAIL_OAUTH_REFRESH_TOKEN: env.GMAIL_OAUTH_REFRESH_TOKEN,
  };
  const mailer = gmailMailer(mailEnv, fetchFn);
  return {
    ...createSupabaseApprovalDb(creds, fetchFn),
    async isRefunded(reference) {
      return (await refundedReferences(store, fetchFn)).has(safeSegment(reference));
    },
    isActivatablePlan: (plan) => Object.prototype.hasOwnProperty.call(LIMITS, plan),
    async recordApproval(reference, details) {
      await appendAudit(store, { action: "approve", target: safeSegment(reference), admin: "auto:interac-autodeposit", reason: null, details }, fetchFn);
    },
    async notifyCustomer(email, data) {
      if (!isValidRecipient(email) || !recipientAllowed(mailEnv, email)) return false;
      try {
        for (const kind of ["payment_confirmation", "purchase_receipt"] as const) {
          const { subject, text } = renderTransactionalEmail(kind, data);
          await mailer.send({ to: email, subject, text });
        }
        return true;
      } catch (err) {
        console.error("[payment-check] customer email failed", (err as { code?: string } | null)?.code || "unknown");
        return false;
      }
    },
  };
}

interface ScheduledControllerLike {
  cron: string;
  scheduledTime: number;
}

interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

export async function runPaymentCheck(env: Env, fetchFn: typeof fetch = fetch) {
  // Alerts go to the business inbox; the Gmail account the Worker reads is the e-Transfer inbox (DEFAULT_PAYMENT_EMAIL).
  const alertEmail = env.ADMIN_ALERT_EMAIL || CONTACT_EMAIL;
  const accessToken = await fetchAccessToken(
    { clientId: env.GMAIL_OAUTH_CLIENT_ID, clientSecret: env.GMAIL_OAUTH_CLIENT_SECRET, refreshToken: env.GMAIL_REFRESH_TOKEN },
    fetchFn,
  );
  return scanForPayments(
    {
      gmail: createGmailPort(accessToken, fetchFn),
      db: createSupabasePaymentDb({ url: env.SUPABASE_URL, serviceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY }, fetchFn),
      alerts: createAlertPort(
        {
          senderAddress: env.GMAIL_SENDER_ADDRESS,
          clientId: env.GMAIL_OAUTH_CLIENT_ID,
          clientSecret: env.GMAIL_OAUTH_CLIENT_SECRET,
          refreshToken: env.GMAIL_OAUTH_REFRESH_TOKEN,
          to: alertEmail,
        },
        fetchFn,
      ),
      adminAlertFallbackEmail: alertEmail,
      ...(env.AUTO_APPROVE_ENABLED === "true" ? { autoApprove: createAutoApprovePort(env, fetchFn) } : {}),
    },
    decodeBase64UrlToUtf8,
  );
}

export default {
  scheduled(_controller: ScheduledControllerLike, env: Env, ctx: ExecutionContextLike): void {
    ctx.waitUntil(
      runPaymentCheck(env).then(
        (result) => console.log("[payment-check] scan complete", JSON.stringify({
          scanned: result.scanned,
          alreadyProcessed: result.alreadyProcessed,
          matched: result.matchedPendingApproval.length,
          autoApproved: result.autoApproved.length,
          noMatch: result.noMatch.length,
          errors: result.errors.length,
          stalePending: result.stalePending.length,
        })),
        (err) => {
          console.error("[payment-check] scan failed", err instanceof Error ? err.message : String(err));
          throw err;
        },
      ),
    );
  },
};
