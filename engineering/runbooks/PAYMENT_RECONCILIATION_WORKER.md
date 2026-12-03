# Payment reconciliation Worker: implementation record and owner instructions

Status (2026-12-03): **implemented and verified offline. Not deployed. Production cron disabled.**
Nothing here writes to the production database or deploys a Worker. Enabling it needs your final authorization.

## 1. What changed

| File | Purpose |
|---|---|
| `workers/payment-reconciliation/core.ts` | Port of `api/services/gmailAgent.ts` `scanForPayments()`: same sender query, reference and amount patterns, alert wording, stale-pending threshold (48 h). Adds lease-based claims. |
| `workers/payment-reconciliation/adapters.ts` | Supabase over PostgREST (service role), Gmail REST, and the existing Gmail sender for alerts (`functions/api/_mailer.ts`). |
| `workers/payment-reconciliation/index.ts` | Scheduled handler. Does nothing unless `PAYMENT_RECONCILIATION_ENABLED` is exactly `"true"`. No HTTP route. |
| `wrangler.payment-reconciliation.jsonc` | Worker config. Ships with `PAYMENT_RECONCILIATION_ENABLED: "false"`. |
| `supabase/migrations_pending_approval/create_gmail_processed_messages.sql` | Creates `gmail_processed_messages` and `stale_payment_alerts` if absent. Adds claim columns. RLS on, anon and authenticated revoked. Backward compatible with the current scanner. |
| `supabase/migrations_pending_approval/create_gmail_processed_messages.preflight.sql` | Read-only preflight. |
| `supabase/migrations_pending_approval/create_gmail_processed_messages.down.sql` | Rollback. Refuses while either table has rows. |
| `tests/devin/payment-reconciliation.pg.test.ts` | 16 offline tests on an isolated Postgres (PGlite). |

Not changed: the analyzer Workers, the Pages project, `payments`, credits, access codes, the Vercel crons, and `api/services/gmailAgent.ts`.

## 2. Guarantees

- **Never approves, never grants access, never writes to `payments` or credits.** A match produces an alert only. Approval stays with `POST /api/admin/approve-payment` (admin secret).
- **Claim before alert.** Each message takes a 10-minute lease before any alert is sent. Only the lease holder may alert or finish it. Concurrent runs cannot both alert for one message.
- **A failed alert is retried.** The claim is released, so the next run sends it again.
- **Interrupted runs.** If the process dies after alerting but before recording, the lease expires and the next run alerts again. That is a duplicate alert, never a lost one. No credit is created by this path.
- **Label failures do not re-alert.** The processed label is applied after the record is written.
- **Unmatched emails** are recorded as processed and alerted, as the scanner did.

Known intentional differences from the Express scanner:
- The scanner selected then inserted, which two concurrent runs could both pass. The Worker claims atomically.
- A failed label previously fell into the error path and raised a false processing-error alert. Now it is logged only.

## 3. Verified offline (not in production)

- `npx vitest run tests/devin/payment-reconciliation.pg.test.ts`: 16/16 pass. Covers duplicates, two concurrent runs (one alert per message), lease takeover, retry after a failed alert, interruption after alerting, label failure, unmatched outcomes, stale-pending alerts, RLS and privilege revocation, legacy row compatibility, regex parity with `gmailAgent.ts`, body decoding, kill switch, fail-closed config, and PostgREST request shape.
- `npx tsc --noEmit -p .`: clean.
- `api/services/gmailAgent.test.ts`: 11/11 pass, unchanged.

Limits: PGlite is a single-connection Postgres. The concurrency test proves the claim logic, not behaviour under real network races. A real PostgREST run is still required before enabling.

## 4. Owner-only steps

Do these in order. Nothing is enabled until every earlier step passes.

### Step A. Google OAuth grant for the reconciliation mailbox (Google Cloud Console)

The existing refresh token only has `gmail.modify`. The Worker also sends alert emails, which needs `gmail.send`. Create a new grant with both scopes.

1. Open https://console.cloud.google.com/ and select the project that already holds the CYFSA OAuth client.
2. APIs & Services > Library > confirm **Gmail API** is enabled.
3. APIs & Services > OAuth consent screen. Set the app to **In production** (Publish app). In *Testing* mode a refresh token expires after 7 days, and the Worker will stop working silently.
4. APIs & Services > Credentials > the OAuth 2.0 Client ID (Web application). Note its **Client ID** and **Client secret**. Make sure `https://developers.google.com/oauthplayground` is in its Authorized redirect URIs.
5. Open https://developers.google.com/oauthplayground . Click the gear icon, tick **Use your own OAuth credentials**, and enter the Client ID and Client secret from step 4.
6. In Step 1, paste these two scopes exactly:
   - `https://www.googleapis.com/auth/gmail.modify`
   - `https://www.googleapis.com/auth/gmail.send`
7. Click **Authorize APIs**, sign in with the **reconciliation mailbox** (the account that receives Interac notifications), and approve both scopes.
8. Step 2: **Exchange authorization code for tokens**. Copy the **Refresh token**. Do not paste it into any chat or file.

Expected result: the token response includes a `refresh_token`. If it does not, revoke the app at https://myaccount.google.com/permissions and repeat from step 5.

### Step B. Store the secrets in Cloudflare (never in the repo)

Run from the repository root with `wrangler` logged in. Each command prompts for the value.

```powershell
npx wrangler secret put RECONCILE_GMAIL_CLIENT_ID --config wrangler.payment-reconciliation.jsonc
npx wrangler secret put RECONCILE_GMAIL_CLIENT_SECRET --config wrangler.payment-reconciliation.jsonc
npx wrangler secret put RECONCILE_GMAIL_REFRESH_TOKEN --config wrangler.payment-reconciliation.jsonc
npx wrangler secret put SUPABASE_SERVICE_ROLE_KEY --config wrangler.payment-reconciliation.jsonc
```

For `SUPABASE_SERVICE_ROLE_KEY`, copy the **service_role** key from https://supabase.com/dashboard/project/nxfhvebzzobegubefcda/settings/api-keys (labelled "service_role", secret). Do not use the anon key.

Expected result: each command prints "Success! Uploaded secret ...". The values are not shown again.

Plain variables, added to the `vars` block of `wrangler.payment-reconciliation.jsonc` before deploy (neither is a secret):
- `RECONCILE_GMAIL_ADDRESS`: the reconciliation mailbox address (the sender).
- `ADMIN_ALERT_EMAIL`: the address that receives alerts.

### Step C. Migration (production database write; needs your written approval)

1. Confirm the release backup in `engineering/runbooks/RELEASE_RUNBOOK_20261203.md` section 1 is complete.
2. Run the **read-only** preflight `create_gmail_processed_messages.preflight.sql` in the Supabase SQL editor (https://supabase.com/dashboard/project/nxfhvebzzobegubefcda/sql). Expected: both `*_exists` values are shown; the payments query returns six rows.
3. Give written approval. Claude then applies `create_gmail_processed_messages.sql` through the migration tool, which records a history row.
4. Verify with these read-only queries. Expected results:
   - `select has_table_privilege('anon','public.gmail_processed_messages','SELECT');` returns **false**.
   - `select relname, relrowsecurity from pg_class where relname in ('gmail_processed_messages','stale_payment_alerts');` returns **true** for both.

Note: `enable_rls_free_usage_gmail_stale.sql` (already pending, not applied) also enables RLS on these two tables. This migration covers that part. Apply only one of them. If you apply the older file first, this one is still safe to run afterwards.

### Step D. Keep production disabled, then stage-verify

- Do **not** deploy yet. The config ships with `PAYMENT_RECONCILIATION_ENABLED: "false"`.
- The repository has no separate staging Supabase project. The configured `SUPABASE_URL` is the production project. So **do not enable this Worker against it** to test. Verification is offline only until you decide otherwise.
- The Vercel cron `/api/admin/check-payments` keeps running. Do not disable it until the Worker is enabled and verified.

### Step E. Deploy and enable (only after final production authorization)

1. Deploy with the kill switch still off:
   ```powershell
   npx wrangler deploy --config wrangler.payment-reconciliation.jsonc
   ```
   Expected: deploy succeeds. The cron runs every two minutes and logs `skipped` (no Gmail or database call).
2. Enable it: in `wrangler.payment-reconciliation.jsonc`, change `"PAYMENT_RECONCILIATION_ENABLED": "false"` to `"true"`, then run the deploy command again. (It is a config var, not a secret, so it must be changed in the file and redeployed.)
   Expected: the next run logs `payment_reconciliation_run` with counts and no addresses or reference numbers.
3. Within one hour, check the admin inbox and the `gmail_processed_messages` table. New messages should show `claim_state = 'done'`, and the counts should match the Vercel scanner's.
4. Only after step 3 is clean, remove `/api/admin/check-payments` from `vercel.json`. Do not do this before.

**Rollback:** set `PAYMENT_RECONCILIATION_ENABLED` back to `"false"` in the config and redeploy (the kill switch takes effect on the next run). Or `npx wrangler delete --name cyfsa-payment-reconciliation --config wrangler.payment-reconciliation.jsonc`. Restore the Vercel cron if it was removed. Do not run the `.down.sql` against production while rows exist.

## 5. Open items

- Real PostgREST and Gmail behaviour is unverified until a supervised enable, because no staging database exists.
- The Vercel scanner and the Worker share `gmail_processed_messages`. Running both is safe for message dedupe, but the Vercel scanner's select-then-insert can still race the Worker in rare cases. Keep the overlap short.
- The revised parent-facing prompt is **not deployed and not live-verified**; this work does not change it.
