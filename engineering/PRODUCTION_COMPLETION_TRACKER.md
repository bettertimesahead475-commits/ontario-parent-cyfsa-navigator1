# Production Completion Tracker

Owner directive of 2026-12-06. A status is DONE only when its acceptance check passed; evidence is listed.

## Live release (2026-12-06, 19:2x UTC)

| Item | Value |
|---|---|
| Release commit | `fa8264f2228827a6f3d6cee286b6bcf190ce6eae` (PR #254), fast-forwarded to `main`, `engineering/integration`, `migration/cloudflare-staging-20261029` |
| Pages (cyfsanavigator.com, www) | project `cyfsa-navigator-git-staging`, deployment `f889b827-8abb-4d2b-86d0-a2abdf4af7c7` (canonical) |
| Executor Worker | `cyfsa-analyzer-queue-consumer` version `073474f2-f724-4546-937d-c70b8bc54a51`; secrets `ANTHROPIC_API_KEY`, `STAGING_SUPABASE_SERVICE_ROLE_KEY` intact |
| Database | Supabase `nxfhvebzzobegubefcda` (unchanged target; `APP_ENVIRONMENT` is not set anywhere) |
| Analytics D1 | `cyfsa-analytics-production` (`18e8a027-1e4f-4cb8-9a48-e8b248389435`) bound as `CAMPAIGN_DB` |

**Rollback.** Pages: roll back to deployment `4af3de7a` (commit `b1d5484`); older fallback `0cc59589`.
Executor: `npx wrangler rollback 965ad657-766a-4e8c-a5a2-e4b89b0ca78a --config wrangler.staging-job-service.jsonc`.
DB: the four 2026-12-06 migrations are additive (new empty tables plus grants). Their down scripts are in
`supabase/migrations_pending_approval/`. Old code ignores the new tables, so a code rollback does not need a DB rollback.

**Pages build queue.** Git-triggered deployments are disabled on the project: production deployments are off, and
previews are set to `none`. A push creates `queued: idle` entries that never build; about 50 of them are present and
harmless. Production deployments are created by `POST /accounts/{acct}/pages/projects/cyfsa-navigator-git-staging/deployments`
with `branch=migration/cloudflare-staging-20261029`.

## Backup and migrations (production DB `nxfhvebzzobegubefcda`)

- **Logical backup.** Taken with `scripts/db/logical-backup/backup.mjs`: 46 tables, 71 rows, schema DDL and grants. It
  is stored outside the repository in `C:\Users\pelki\cyfsa-backups\nxfhvebzzobegubefcda-20261206\`.
  - Restore was verified in a disposable local PostgreSQL 17: 46/46 tables match production by row count and md5.
  - Not included: 126 Storage objects (the migrations do not touch Storage). The project has no platform backups
    (free tier, PITR off).
- **Applied migrations.** Each was rehearsed on the restored replica (apply, re-apply, rollback, re-apply), then applied
  atomically with history rows:
  - `20261206190000_create_navigator_case_items`
  - `20261206190100_create_navigator_case_assessments`
  - `20261206190200_create_legal_chatbot_tables`
  - `20261206190300_case_workspace_service_role_grants`
- **Post-check.** All 45 pre-existing data tables are unchanged, and `schema_migrations` went from 16 to 20 rows. The
  new tables have RLS on, `service_role` has full access, and anon and authenticated have none.

## Live verification (2026-12-06, after deploy)

| Check | Result |
|---|---|
| `/`, `/pricing`, www | 200; CSP and HSTS present |
| `/api/health`, `/api/status` | 200 (`status: ok`, `platform: cloudflare-pages`) |
| Admin API (`session`, `customers`, `access-codes`, `revenue`, `campaign-analytics`, `audit`, `email-outbox`, `trust-interac`) | 401 anonymous and 401 with a forged bearer token |
| Case Workspace (`/api/workspace/cases`, `/cases/{id}/items`), `/api/final-case-assessment`, `/api/professional-workspace` | 401 unauthenticated |
| Analytics intake on cyfsanavigator.com | Synthetic schema-valid browser `page_view` is recorded (D1 row id 1, `path=/`, no attribution). This is the release smoke event; it is the only row |
| Analytics gate | Same event to www and to the `*.pages.dev` host: 204, nothing recorded. curl user agent and PII-shaped payloads (email key, 8-digit label) are rejected or dropped |
| Consent UI | Consent and decline strings are present in the production bundle `index-B1JTkXYD.js` |

## Checklist

| Area | Status | Evidence / blocker |
|---|---|---|
| Release quality gates (`fa8264f`) | DONE | tsc clean; vitest 6,871 passed; browser e2e 19/19; build OK; PR #254 CI, SonarCloud (0 security issues), browser, test and verify all pass |
| Production deploy (executor, then Pages) | DONE | IDs above; live checks above |
| Merge into main | DONE | Fast-forward to `fa8264f`; no force push |
| Lawyer Case Brief in the $149 package | DONE | PR #247, included in the release |
| Analytics in production | DONE | Gate is `ANALYTICS_ENABLED=true` + `ANALYTICS_SCOPE=production` + canonical host (deliberately not `APP_ENVIRONMENT`); D1 recording verified |
| Owner analytics dashboard access control | DONE | `/api/admin/campaign-analytics` 401 without admin session |
| Backups before migrations | DONE | Above |
| Case Workspace / FCA / chatbot tables in the live DB | DONE (schema) | Tables exist with grants. Authenticated end-to-end use on production is not yet exercised (see the authenticated AI tests row) |
| 28P01 SQL auth failure | RESOLVED (no change needed) | It came from the unused `qboidsfpjuxeqtfotryj` project through an MCP connector. The site never uses it; no credential was rotated |
| 504s | ANALYSED | Scanner bursts and non-browser clients; no browser-visitor 504 found. Recommended (free): a WAF custom rule for `*.php` and dot-file probes; not applied |
| Payment fulfilment (#253) | PARTIAL | Live: admin-verified approval issues one code (compare-and-set). Missing: automatic access-code email (needs outbox migration F and an email-provider credential, neither available); payment-check cron Worker not deployed. No code is ever issued from an unverified notification |
| Legal Assistant chatbot | NOT ENABLED | Tables exist. Needs a `LEGAL_KB_DB` D1 knowledge base loaded in production and the `LEGAL_CHAT_*` / `VITE_LEGAL_CHAT_ENABLED` flags. Its LLM cost needs a budget decision |
| Workers Paid / cpu_ms | BLOCKED (owner billing) | No subscription on the account; activation needs the owner in the dashboard |
| R2 | BLOCKED (owner billing) | API code 10042 (not enabled) |
| Vercel removal | PARTIAL | No live dependency. GitHub app uninstall needs the owner. `vercel.json` remains because one test reads it |
| Real authenticated AI tests on production | BLOCKED | Needs an isolated test account or an owner Firebase ID token |
| Sonar medium reliability items | OPEN | Regex S8786 (`legalPronunciation.ts`, `LearnArticlePage.tsx`, `parentReportPdf.ts`, `citationVerification.ts`); `tabIndex` S6845. No security issues |
