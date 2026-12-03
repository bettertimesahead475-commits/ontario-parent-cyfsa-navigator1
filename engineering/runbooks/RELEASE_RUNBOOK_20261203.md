# Release runbook: CYFSA Navigator (prepared 2026-12-03)

Status: **preparation only. Nothing in this runbook has been executed against production.**
Release SHA under review: `27a0c35` on `engineering/integration` (PR #223 simplification included).
Production Supabase project: `nxfhvebzzobegubefcda` (`https://nxfhvebzzobegubefcda.supabase.co`). Do not identify it by display name.
Dashboard: https://supabase.com/dashboard/project/nxfhvebzzobegubefcda

Rules that apply to every step:
- Production data is live, confidential customer data. Do not delete or modify existing records. Do not upload backups to GitHub, public storage or third-party services.
- Do not extract or request production service-role credentials.
- Take the backup (section 1) and get written owner approval before any production write.
- Every production write goes through `apply_migration` (writes a history row). Record `select max(version) from supabase_migrations.schema_migrations` before each step.
- Never run any `.down.sql` against production except where this runbook says so.
- Recompute each file's SHA-256 (`sha256sum <file>`) and compare to `engineering/MIGRATION_RELEASE_REGISTER.md` before applying.

---

## 0. Current production state (read-only, 2026-12-03)

| Object | Present in production |
|---|---|
| `accounts`, `navigator_matters` | yes |
| `navigator_case_items`, `navigator_case_assessments`, `navigator_case_documents`, `navigator_case_analysis_syncs`, `navigator_settlement_exceptions` | **no** |
| `gmail_processed_messages` | **no** (the payment scanner's dedupe table; see section 6) |
| `navigator_rate_limit_hits`, `navigator_report_cache`, `transactional_email_outbox` | **no** |
| Storage bucket `case_documents` | **no** |
| Storage bucket `analysis_jobs` | yes, private |
| Migrations A and B | applied (`20261127163256`, `20261127163309`); no snapshot was taken before them |
| Migrations P, G, D, C, F, case items, case assessments | not applied |
| Migration E | not applied; **not in this release** |

## 1. Backup (must complete first)

Owner action required for a Supabase-managed restore point (see the owner checklist). Claude-side steps:

1. **Schema dump** (owner runs with the connection string from the Supabase dashboard, the Connect panel, using the session pooler URI; the password is entered by the owner, never by Claude):
   ```powershell
   supabase db dump --db-url "<OWNER-SUPPLIED-CONNECTION-STRING>" -f .\backup_schema_20261203.sql
   supabase db dump --db-url "<OWNER-SUPPLIED-CONNECTION-STRING>" --data-only -f .\backup_data_20261203.sql
   ```
   Expected: both files exist, are non-empty, and the data file is dated after the last write.
2. **Storage backup**: download the private buckets (`analysis_jobs`, and `case_documents` if it exists) with the dashboard download method (Storage > bucket > select all > download). Do not use a script with service-role keys.
3. Store both dumps off-site in an encrypted location controlled by the owner. Not in the repository.
4. Record the Supabase restore point time shown on the Database > Backups page.

Restore drill evidence: `engineering/runbooks/DATABASE_BACKUP_RESTORE_EVIDENCE.md` (disposable PostgreSQL 17, PASS).

## 2. Migration sequence (production; one owner approval covers the sequence, each gate must pass)

| Step | Migration | Preflight gate | Rollback |
|---|---|---|---|
| 0 | Ratify A and B (already applied, no snapshot). Use the audited matcher only (`0888970`, or #199 once merged). Never re-apply the RC copy of A. Run A then B via #192's `apply-a-if-absent.sql`. | Owner ratification recorded | Forward repair only. Never run `free_scan_reservation_functions.down.sql` on live. |
| 1 | Backup (section 1) | Dumps exist and are non-empty | Restore from dump; reconcile by stable key, not timestamp |
| 2 | G (`payments_service_role_review_update.sql`) and P (`supabase/migrations/20261110004740_preserve_monthly_renewal.sql`) in one window. Run G preflight and P preflight first. | Both preflights `ok`; `has_column_privilege('service_role','public.payments','status','UPDATE')` true; `preserve_monthly_renewal_P.postcheck.sql` all `ok` | If P fails, run G `.rollback.sql` at once. After P commits: P rollback, then G rollback. If P is re-applied, run `preserve_monthly_renewal_P.reapply_backfill.sql` straight after. |
| 3 | D (`access_codes_one_redemption_per_reference.sql`) | D preflight blocking rows `ok` | D `.rollback.sql`, then P's if needed |
| 4 | C (`create_navigator_rate_limit_hits.sql`), with `PERSISTENT_RATE_LIMITS` unset | Preflight checksum per #198 | `rollback_navigator_rate_limit_hits.sql` |
| 5 | F (`create_transactional_email_outbox.sql`); no emails sent during this step | F preflight `ok` | Forward-only repair per #193. Do not run `.down.sql` on live (it deletes pending rows and dedupe history). |
| 6 | Case workspace: `create_navigator_case_items.sql`, then `create_navigator_case_assessments.sql`. Run the paired `.down.sql` only in a disposable database. | Both tables absent before; RLS enabled on both; no grants to `anon` or `authenticated`; references to `navigator_matters` and `accounts` resolve | `create_navigator_case_assessments.down.sql`, then `create_navigator_case_items.down.sql` (only if the tables are empty; they are absent today) |
| 7 | Case documents bucket `case_documents` (private) | Bucket private; no public URLs; see section 4 | Delete the empty bucket |
| — | E (`paid_sessions_early_renewal_keeps_credits.sql`) | **Not in this release** | — |

Also not in this release: `create_navigator_analysis_ledger.sql`, `create_navigator_report_cache.sql` (behind flags, off by default), #212 ledger, and #192 counters.

Pre-step SQL (read-only):
```sql
select max(version) from supabase_migrations.schema_migrations;
select to_regclass('public.access_codes'), to_regclass('public.payments'), to_regclass('public.navigator_rate_limit_hits'), to_regclass('public.transactional_email_outbox');
```

## 3. Deployment order (after steps 2 to 6 pass)

1. Executor Worker `cyfsa-analyzer-queue-consumer` from `wrangler.staging-job-service.jsonc`. Confirm `ANALYZER_FORENSIC_OUTPUT=compact`.
2. Manual Pages production deployment of the same commit to `cyfsa-navigator-git-staging` (production branch).
3. Smoke tests per `engineering/RELEASE_CHECKLIST.md`, plus one synthetic Quick and one synthetic Forensic job through the queue. Synthetic documents only. No paid AI calls beyond the approved budget.
4. Leave unset: `ANALYZER_FORENSIC_REDFLAG_PARTS`, `ANALYZER_FORENSIC_CHRONOLOGY_PARTS`, `ANALYZER_FORENSIC_LIGHT_SECTIONS`, `FORENSIC_SECTION_CONCURRENCY`.
5. Check the executor's `cpu_ms` in the Cloudflare dashboard before raising concurrency above 3.

Rollback: Pages to deployment `0cc59589` (commit `82dfe65`); executor to version `d030585d`. The relay `cyfsa-staging-analyzer-queue-consumer` is unchanged.

## 4. Private storage and access controls (verify before enabling the case workspace)

Required state, checked read-only in the Supabase dashboard (Storage and SQL editor):

```sql
select id, name, public from storage.buckets where id in ('case_documents','analysis_jobs');
-- expected: case_documents public = false; analysis_jobs public = false
select policyname, cmd, roles from pg_policies where schemaname = 'storage' and tablename = 'objects';
-- expected: no policy grants anon or public read on case_documents
select relname, relrowsecurity from pg_class where relname in ('navigator_case_items','navigator_case_assessments','navigator_case_documents') and relnamespace = 'public'::regnamespace;
-- expected: relrowsecurity = true for each table that exists
```

Application rule (already in code, `functions/api/_case-documents.ts`): the bucket is accessed only server-side with the service role. Account and case identity come from the verified session, never from client input.

Enable the workspace only if all three checks above pass. Otherwise keep the workspace flag off.

## 5. Vercel crons (keep connected until replaced)

`vercel.json` currently runs:
- `/api/admin/check-payments` every 2 minutes
- `/api/admin/marketing/run-scheduler` every 5 minutes
- `/api/admin/monitoring/run` every 10 minutes

Do **not** disconnect Vercel until each responsibility has a verified replacement on staging, and production has its own owner approval.

Cloudflare Pages cannot host cron triggers. A separate Worker with a `scheduled` handler is required. **This Worker is not yet implemented or deployed.** Status by responsibility:

| Vercel cron | Replacement status |
|---|---|
| `check-payments` (Gmail payment scan) | Blocked: needs owner-supplied Gmail OAuth secrets (`GMAIL_REFRESH_TOKEN` and client credentials) for Cloudflare, and the missing `gmail_processed_messages` table (dedupe) must be created first. Duplicate-payment protection depends on that table. |
| `run-scheduler` (marketing) | Owner decision needed: `marketing_posts` has 0 rows, so the scheduler is dormant. Either retire the cron or keep it on Vercel until a real need exists. |
| `monitoring/run` | Implementable in a Worker that reuses the Cloudflare admin monitoring logic (`functions/api/admin/[[path]].ts`). Not yet built. |

Required auth for any replacement endpoint: admin secret or cron secret, checked before any work. Payment reconciliation must keep the duplicate-payment safeguards (dedupe on `gmail_processed_messages` or `payments` reference numbers) and must not auto-approve payments.

## 6. Gmail payment scanner: table decision

`gmail_processed_messages` is referenced by `supabase/migrations/20261005_marketing_agent.sql` and `supabase/migrations_pending_approval/enable_rls_free_usage_gmail_stale.sql` as if it already exists. It does not exist in production. Until it exists, the scanner's dedupe cannot work, so `check-payments` is likely failing today. Owner decision required:
- Create the table with RLS enabled, no anon or authenticated grants, and service-role-only access (preferred), or
- Keep the scanner paused until the Cloudflare replacement is ready.

Either way, do not re-run payment approvals for old messages.

## 7. Post-release verification

- Payments: `select status, count(*) from payments group by status;` before and after. No rows change except through the app.
- Credits and access: spot-check existing paid sessions are unchanged (row counts before and after match).
- Analyzer: one synthetic Quick and one synthetic Forensic job complete and produce a report.
- Parent prompt: the revised parent-facing wording from `27a0c35` is **NOT deployed to production and NOT live-verified.** Live verification needs an approved paid run and is outstanding.

---
---

## 8. Production protection, protected baseline and rollback

Founder-confirmed: Basic Review and Forensic Deep Scan work on cyfsanavigator.com. Their functionality takes priority over every new feature. Nothing in this runbook deploys to production without final owner authorization.

### 8.1 Protected baseline (recorded 2026-12-03, independently verified in Cloudflare)

| Component | Current protected version | Commit | Role in the live analyzer path |
|---|---|---|---|
| Pages `cyfsa-navigator-git-staging` (serves cyfsanavigator.com) | deployment `4af3de7a-eecc-4cc6-a91e-80150c1b05ad` | `b1d5484a4725757debc00ba3fa204b75aa60194f` | Producer: enqueues to `cyfsa-staging-analyzer-jobs` (`wrangler.pages.jsonc`, binding `ANALYZER_JOBS_QUEUE`) |
| Worker `cyfsa-staging-analyzer-queue-consumer` (relay) | version `fe359bd3-8130-421e-a160-bbc0b01c899a` | repo `wrangler.analyzer-queue-staging.jsonc` | Consumer of `cyfsa-staging-analyzer-jobs`; calls the executor through service binding `ANALYZER_EXECUTOR` |
| Worker `cyfsa-analyzer-queue-consumer` (executor) | version `965ad657-766a-4e8c-a5a2-e4b89b0ca78a` | repo `wrangler.staging-job-service.jsonc` | Runs the analyzer jobs |
| Worker `cyfsa-production-analyzer-queue-consumer` | version `7cca1a47-e29b-40ef-ada4-4c992e3c39d2` | repo `wrangler.production-analyzer-queue-consumer.jsonc` | **Not in the live analyzer path.** Consumes `cyfsa-analyzer-jobs`; no Pages producer targets that queue in the repo; analyzer flag off. Keep unchanged. |
| Supabase `nxfhvebzzobegubefcda` | migrations A and B applied; P, G, D, C, F, case tables not applied | n/a | see 8.3 |

Retained as historical references only (not rollback targets for the current baseline):
- Pages deployment `0cc59589-2be1-43d9-b41f-ff0c0c048792` (commit `82dfe65`), from the 2026-11-27 register.
- Executor version `d030585d` (deployment `8887f1f5`), from the 2026-11-27 register.

### 8.2 Effective queue routing (verified live bindings)

Independently checked in Cloudflare production configuration (2026-12-03):

1. Production branch: `migration/cloudflare-staging-20261029`.
2. Pages `ANALYZER_JOBS_QUEUE` targets queue `cyfsa-staging-analyzer-jobs`.
3. Queue `cyfsa-staging-analyzer-jobs` has one consumer subscription: Worker `cyfsa-staging-analyzer-queue-consumer` (relay, `fe359bd3`), DLQ `cyfsa-staging-analyzer-dead-letter`, batch size 1, max retries 5, max concurrency 2. Confirmed with `wrangler queues consumer list` (read-only).
4. Relay `ANALYZER_EXECUTOR` targets Worker `cyfsa-analyzer-queue-consumer` (executor, `965ad657`).
5. Executor `ANALYZER_JOBS_REQUEUE` targets queue `cyfsa-staging-analyzer-jobs`.
6. Queue `cyfsa-analyzer-jobs` has **no consumers** (confirmed read-only). The production consumer `cyfsa-production-analyzer-queue-consumer` (`7cca1a47`) is therefore not subscribed to any queue and is not on the live analyzer path. Keep it unchanged.

Live analyzer rollback responsibility: **Pages `4af3de7a`, relay `fe359bd3`, executor `965ad657`.**

Pre-deploy gate (must hold before any production deployment is authorized): re-run `npx wrangler queues consumer list cyfsa-staging-analyzer-jobs` and confirm it still shows only the relay, and confirm `cyfsa-analyzer-jobs` still has no consumer. If either differs, stop and record the difference here.

### 8.3 Compatibility rules for the database

- Every migration in section 2 must keep the live analyzers (`4af3de7a` / `fe359bd3` / `965ad657`) working. Verified in the register: P keeps the RPC signature; G adds only a column grant; C and F add objects only; D's new error can only occur for a second access code on one payment (live has 0 codes).
- Migration E is **not compatible** with the live app and is excluded from this release.
- The case workspace tables are new objects only. Ship them with the workspace flag off, and confirm the analyzer code paths do not reference them before enabling.

### 8.4 Immediate rollback procedure

If either analyzer regresses after any deploy:

1. **Pages:** Cloudflare dashboard > Workers & Pages > `cyfsa-navigator-git-staging` > Deployments > `4af3de7a-eecc-4cc6-a91e-80150c1b05ad` > Rollback to this deployment. Verify the site, then a synthetic Basic Review and a synthetic Forensic Deep Scan.
2. **Executor:** Workers > `cyfsa-analyzer-queue-consumer` > Versions > `965ad657-766a-4e8c-a5a2-e4b89b0ca78a` > Rollback. Confirm `ANALYZER_FORENSIC_OUTPUT=compact` is set.
3. **Relay:** Workers > `cyfsa-staging-analyzer-queue-consumer` > Versions > `fe359bd3-8130-421e-a160-bbc0b01c899a` > Rollback, only if its version was changed.
4. **Production consumer:** not on the live path; leave unchanged.
5. **Database:** do not run any `.down.sql` on live. Roll back a migration only in the order in section 2, and only if that migration caused the regression. Otherwise leave the schema in place; the working app does not use the new objects.
6. Confirm customer access: one existing customer account can open an existing report, and credit balances match the pre-deploy snapshot.

### 8.5 Preserve customer state

- Do not delete or modify existing records, payments, credits, reports or accounts.
- Record row counts for `payments`, `access_codes`, `navigator_paid_sessions` and `free_usage` before and after each step.
- Keep analyzer models, queue handling, timeouts, retries and credit handling unchanged.

### 8.6 Postponement rule

If the case workspace or payment changes cannot be verified safely on staging, postpone them. Do not compromise the working analyzers to ship them.

### 8.7 Testing and release boundary

- All remaining development and integration testing runs outside production. No paid AI testing without explicit authorization. No production deployment without final owner authorization.
- The revised parent-facing prompt is **not deployed and not live-verified**.
