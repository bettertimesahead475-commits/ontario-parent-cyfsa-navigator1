// Cloudflare Worker entry for payment reconciliation. Replaces the Vercel cron /api/admin/check-payments for the
// Gmail payment scan only. Production stays disabled: the Worker does nothing unless PAYMENT_RECONCILIATION_ENABLED
// is exactly "true", and that var ships as "false" in wrangler.payment-reconciliation.jsonc.
//
// Secrets (set with `wrangler secret put`, never in config and never logged):
//   SUPABASE_SERVICE_ROLE_KEY, RECONCILE_GMAIL_CLIENT_ID, RECONCILE_GMAIL_CLIENT_SECRET, RECONCILE_GMAIL_REFRESH_TOKEN
// Vars: PAYMENT_RECONCILIATION_ENABLED, SUPABASE_URL, RECONCILE_GMAIL_ADDRESS, ADMIN_ALERT_EMAIL
import { gmailMailer, type TransactionalEmailEnv } from '../../functions/api/_mailer';
import { reconcilePayments, type ScanResult } from './core';
import { alertPortFromMailer, gmailRestPort, postgrestClient, postgrestReconciliationDb } from './adapters';

export interface Env {
  PAYMENT_RECONCILIATION_ENABLED?: string;
  SUPABASE_URL?: string;
  SUPABASE_SERVICE_ROLE_KEY?: string;
  RECONCILE_GMAIL_CLIENT_ID?: string;
  RECONCILE_GMAIL_CLIENT_SECRET?: string;
  RECONCILE_GMAIL_REFRESH_TOKEN?: string;
  RECONCILE_GMAIL_ADDRESS?: string;
  ADMIN_ALERT_EMAIL?: string;
}

const REQUIRED = [
  'SUPABASE_URL',
  'SUPABASE_SERVICE_ROLE_KEY',
  'RECONCILE_GMAIL_CLIENT_ID',
  'RECONCILE_GMAIL_CLIENT_SECRET',
  'RECONCILE_GMAIL_REFRESH_TOKEN',
  'RECONCILE_GMAIL_ADDRESS',
  'ADMIN_ALERT_EMAIL',
] as const;

export type RunOutcome = { skipped: true } | { skipped: false; counts: Record<keyof ScanResult, number> };

/** One reconciliation pass. Logs counts only: no message ids, reference numbers, addresses or credentials. */
export async function runReconciliation(env: Env, fetcher: typeof fetch = fetch): Promise<RunOutcome> {
  if (env.PAYMENT_RECONCILIATION_ENABLED !== 'true') return { skipped: true };
  for (const name of REQUIRED) {
    if (!env[name]) throw new Error(`payment reconciliation misconfigured: ${name} is not set`);
  }

  const gmail = gmailRestPort(
    {
      clientId: env.RECONCILE_GMAIL_CLIENT_ID!,
      clientSecret: env.RECONCILE_GMAIL_CLIENT_SECRET!,
      refreshToken: env.RECONCILE_GMAIL_REFRESH_TOKEN!,
    },
    fetcher
  );
  const call = postgrestClient(env.SUPABASE_URL!, env.SUPABASE_SERVICE_ROLE_KEY!, fetcher);
  const mailerEnv: TransactionalEmailEnv = {
    TRANSACTIONAL_EMAIL_ENABLED: 'true',
    GMAIL_SENDER_ADDRESS: env.RECONCILE_GMAIL_ADDRESS,
    GMAIL_OAUTH_CLIENT_ID: env.RECONCILE_GMAIL_CLIENT_ID,
    GMAIL_OAUTH_CLIENT_SECRET: env.RECONCILE_GMAIL_CLIENT_SECRET,
    GMAIL_OAUTH_REFRESH_TOKEN: env.RECONCILE_GMAIL_REFRESH_TOKEN,
  };
  const alert = alertPortFromMailer(gmailMailer(mailerEnv, fetcher), env.ADMIN_ALERT_EMAIL!);

  const result = await reconcilePayments({
    gmail,
    db: postgrestReconciliationDb(call),
    alert,
    now: () => new Date(),
    newToken: () => crypto.randomUUID(),
  });

  const counts = {
    scanned: result.scanned,
    alreadyProcessed: result.alreadyProcessed,
    matchedPendingApproval: result.matchedPendingApproval.length,
    noMatch: result.noMatch.length,
    errors: result.errors.length,
    stalePending: result.stalePending.length,
    labelErrors: result.labelErrors.length,
  } as Record<keyof ScanResult, number>;
  console.log(JSON.stringify({ event: 'payment_reconciliation_run', counts }));
  return { skipped: false, counts };
}

/** Minimal structural types for the scheduled-handler contract (the project does not load workers-types globally). */
export interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

export default {
  async scheduled(_controller: unknown, env: Env, ctx: ExecutionContextLike): Promise<void> {
    ctx.waitUntil(
      runReconciliation(env).catch((error: unknown) => {
        // Only the error class and message: adapter errors carry an HTTP status code, never a body or key.
        const message = error instanceof Error ? error.message : 'unknown error';
        console.error(JSON.stringify({ event: 'payment_reconciliation_failed', message }));
      })
    );
  },
  async fetch(): Promise<Response> {
    // No HTTP surface: the Worker only runs on its schedule.
    return new Response('Not found', { status: 404 });
  },
};
