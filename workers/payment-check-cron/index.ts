// Cloudflare Cron Trigger replacing vercel.json's "/api/admin/check-payments" (*/2 * * * *).
// Cron-only: this Worker has no public HTTP route, so the scan cannot be triggered from the internet.
import { decodeBase64UrlToUtf8, fetchAccessToken, createGmailPort } from "./gmail";
import { createAlertPort } from "./mail";
import { scanForPayments } from "./payment-scan";
import { createSupabasePaymentDb } from "./supabase";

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
  PAYMENT_EMAIL?: string;
  ADMIN_ALERT_EMAIL?: string;
}

interface ScheduledControllerLike {
  cron: string;
  scheduledTime: number;
}

interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

export async function runPaymentCheck(env: Env, fetchFn: typeof fetch = fetch) {
  const paymentEmail = env.PAYMENT_EMAIL || "chris@cyfsanavigator.com";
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
          to: env.ADMIN_ALERT_EMAIL || paymentEmail,
        },
        fetchFn,
      ),
      adminAlertFallbackEmail: paymentEmail,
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
