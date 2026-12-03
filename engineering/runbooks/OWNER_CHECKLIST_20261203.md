# Owner checklist: CYFSA Navigator release (prepared 2026-12-03)

Only steps that need you. Each one says where to click or run, the exact action, and the result to expect.
Nothing in this list has been done on production. Each production write waits for your written approval.

Production Supabase project: `nxfhvebzzobegubefcda` (https://supabase.com/dashboard/project/nxfhvebzzobegubefcda)

---

## A. Blocker to resolve first: Vercel account is blocked

**Why:** Every Vercel preview check on PR #225 fails with "Account is blocked" (https://vercel.com/knowledge/why-is-my-account-deployment-blocked). This is an account-level block, not a code failure. Claude has not tried to bypass it.

**Steps:**
1. Open https://vercel.com/dashboard and go to your team or account **Settings > Billing / Usage**.
2. Read the reason shown for the block and resolve it as Vercel directs (usually a payment method or usage-limit issue). Do not add a new paid plan unless you decide to.

**Expected result:** The PR #225 Vercel checks turn green on the next push or re-run.

**Note:** Vercel checks are not the analyzer path. Production still runs on Cloudflare. Until the block is resolved, the PR shows "unstable" but code checks are unaffected.

---

## B. Database backup (before any production migration)

Follow `engineering/runbooks/RELEASE_RUNBOOK_20261203.md`, section 1.

1. **Supabase restore point:** https://supabase.com/dashboard/project/nxfhvebzzobegubefcda/database/backups
   - Confirm the project has backups or point-in-time recovery enabled.
   - Record the time of the most recent restore point.
   - **Expected:** a timestamp is shown. Write it in the release log.
2. **Schema dump and data dump** (run on your own machine):
   - Get the session pooler connection string from https://supabase.com/dashboard/project/nxfhvebzzobegubefcda (Connect button). Use your database password, which you type yourself.
   - ```powershell
     supabase db dump --db-url "<YOUR-CONNECTION-STRING>" -f .\backup_schema_20261203.sql
     supabase db dump --db-url "<YOUR-CONNECTION-STRING>" --data-only -f .\backup_data_20261203.sql
     ```
   - **Expected:** both files exist and are not empty. Do not commit them to GitHub.
3. **Storage download:** https://supabase.com/dashboard/project/nxfhvebzzobegubefcda/storage/buckets
   - Open the `analysis_jobs` bucket, select all files, and download them with the dashboard.
   - **Expected:** a download completes. Store it encrypted and off the repository.

---

## C. Pending migrations (only after B, and with written approval)

The migrations are applied in this order by Claude, after you approve each gate. Full detail: runbook section 2.

| Order | File | Read-only preflight first | Gate to proceed |
|---|---|---|---|
| 1 | `payments_service_role_review_update.sql` (G) with `preserve_monthly_renewal` (P) | G preflight and P preflight | Both report `ok`; P postcheck all `ok` |
| 2 | `access_codes_one_redemption_per_reference.sql` (D) | D preflight | Blocking rows `ok` |
| 3 | `create_navigator_rate_limit_hits.sql` (C) | C preflight | Checksum matches |
| 4 | `create_transactional_email_outbox.sql` (F) | F preflight | `ok`; no emails sent |
| 5 | `create_navigator_case_items.sql`, then `create_navigator_case_assessments.sql` | Table absent before | Tables created with RLS on |
| 6 | `create_gmail_processed_messages.sql` (payment reconciliation) | `create_gmail_processed_messages.preflight.sql` | Both tables created with RLS on, anon revoked |

**Do not apply:** migration E (`paid_sessions_early_renewal_keeps_credits.sql`). It is deferred and not compatible with the live app.

**Expected result for each:** the preflight output is recorded, the migration applies without error, and the post-check returns the expected values in the runbook.

**Read-only verification after step 6:**
```sql
select has_table_privilege('anon','public.gmail_processed_messages','SELECT');  -- expect false
select relname, relrowsecurity from pg_class where relname in ('gmail_processed_messages','stale_payment_alerts'); -- expect true, true
```

---

## D. Gmail OAuth for payment reconciliation (only needed before enabling the Worker)

Follow `engineering/runbooks/PAYMENT_RECONCILIATION_WORKER.md`, section 4, steps A and B.

1. **OAuth consent screen:** https://console.cloud.google.com/apis/credentials/consent
   - Set **Publishing status** to **In production**. In Testing mode the refresh token expires after 7 days.
   - **Expected:** status shows "In production".
2. **Gmail API:** https://console.cloud.google.com/apis/library/gmail.googleapis.com — confirm **Enabled**.
3. **Refresh token with both scopes:** https://developers.google.com/oauthplayground
   - Use your own Client ID and secret (gear icon > Use your own OAuth credentials).
   - Scopes: `https://www.googleapis.com/auth/gmail.modify` and `https://www.googleapis.com/auth/gmail.send`.
   - Sign in with the reconciliation mailbox and exchange the code for tokens.
   - **Expected:** a `refresh_token` is returned. Do not paste it into chat or any file.
4. **Store secrets in Cloudflare** (run from the repository root):
   ```powershell
   npx wrangler secret put RECONCILE_GMAIL_CLIENT_ID --config wrangler.payment-reconciliation.jsonc
   npx wrangler secret put RECONCILE_GMAIL_CLIENT_SECRET --config wrangler.payment-reconciliation.jsonc
   npx wrangler secret put RECONCILE_GMAIL_REFRESH_TOKEN --config wrangler.payment-reconciliation.jsonc
   npx wrangler secret put SUPABASE_SERVICE_ROLE_KEY --config wrangler.payment-reconciliation.jsonc
   ```
   - For `SUPABASE_SERVICE_ROLE_KEY`, copy the **service_role** key from https://supabase.com/dashboard/project/nxfhvebzzobegubefcda/settings/api-keys. Do not use the anon key.
   - **Expected:** each prints "Success! Uploaded secret".
5. **Add two plain variables** to the `vars` block of `wrangler.payment-reconciliation.jsonc`: `RECONCILE_GMAIL_ADDRESS` (the mailbox) and `ADMIN_ALERT_EMAIL` (where alerts go).

**Do not enable the Worker yet.** `PAYMENT_RECONCILIATION_ENABLED` stays `"false"` until final production authorization. Enabling and deploying are separate later steps in the Worker runbook.

---

## E. Final production authorization (your decision, last)

Claude will not deploy or activate anything until you give written approval covering:
1. Backups from section B are recorded.
2. Migrations in section C are approved gate by gate.
3. Secrets in section D are stored, or the payment Worker is explicitly left disabled.
4. The Vercel block in section A is resolved, or you accept that Vercel previews stay failing.

**Your decision:** approve, approve with exceptions, or defer. The payment Worker can stay disabled while the analyzers and parent reports are released.

---

## Items Claude has not done and will not do without you

- Apply any migration to production.
- Activate the payment reconciliation cron.
- Deploy any Worker or Pages build.
- Merge PR #225 into `main` or the production branch.
- Unblock or pay on Vercel.
- Handle any production credential.

The revised parent-facing prompt is **not deployed and not live-verified**. Live verification needs an approved paid run.
