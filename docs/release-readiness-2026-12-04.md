# CYFSA Navigator: release-readiness and integration plan (2026-12-04)

Status: analysis only. Nothing was merged into `main`, deployed, or migrated. No Vercel change was made. Navigator One was not touched.

## 1. Summary

- Eleven open draft PRs (#227–#237) target `engineering/integration`, or a stacked branch. Each one merges cleanly on its own. Sequential trial merges of all eleven onto `origin/engineering/integration` (commit `27a0c351`) also merge without textual conflicts.
- The combined trial branch passes `tsc --noEmit`. The full Vitest run on it gives 6,465 passed, 656 skipped, and **1 failed test**.
- The failing test is a safety guard from PR #235. It says no Pages Function may read `STAGING_SUPABASE_*` outside the environment resolver. **PR #233 and PR #237 each add a direct read, so the guard fails on the combined branch.** Neither PR fails the guard alone. This is the main integration blocker. Fix it before any of these PRs merge.
- Production Supabase is still not bound. Do not set `APP_ENVIRONMENT=production` until #234 and #235 are merged and the production secrets exist (see section 5).
- Nothing here is ready for production. Staging verification of the legal assistant (PR #232) has not been done. Owner decisions are still open (section 6).

## 2. Trial-merge results

Base: `origin/engineering/integration` at `27a0c3513c10d6edeec8d407133766c0e893bf8d`.

| Step | Result |
|---|---|
| Each PR merged alone onto base (#228, #229, #230, #231, #232, #233, #234, #236, #237) | Clean |
| #235 on top of #234 | Clean |
| #227 on base | Clean (its declared base `migration/cloudflare-staging-20261029` is superseded and should be retargeted) |
| All of the above combined (trial branch, local only, not pushed) | Clean merge, `tsc` exit 0 |
| Vitest on combined trial | 480 files: 453 passed, 26 skipped, 1 failed. 7,122 tests: 6,465 passed, 656 skipped, 1 failed |

### Failing guard (blocks integration)

`api/cloudflare-supabase-target.test.ts`, test "no function source reads STAGING_SUPABASE_* directly outside the resolver", reports two offenders:

- `functions/api/_express-port-auth.ts` lines 163–165: the free-tool usage store (`free_tool_usage`) reads `env.STAGING_SUPABASE_SERVICE_ROLE_KEY` and `env.STAGING_SUPABASE_URL`. This comes from PR #233.
- `functions/api/official-forms/[[path]].ts` lines 36–43: the official-forms registry reads the same two names. This comes from PR #237.

Once `APP_ENVIRONMENT=production` is set, these two paths would write to the staging database. The fix is to route both through the resolver from #234/#235, with parity tests. This was not changed here, because those are other PRs' branches. Recommended owner: the thread that owns #233 and #237.

## 3. Duplicated or overlapping functionality

- **Legal chatbot storage (#232):** the PR adds both a D1 schema (`d1/legal-kb/0001_init.sql`, loaded by `shared/legal-intelligence/d1-kb.ts`) and a Supabase migration (`supabase/migrations_pending_approval/create_legal_chatbot_tables.sql` with a rollback). Two stores for the same knowledge base will drift. Choose one source of truth. The D1 schema is the more recent design in the PR history, so D1 should be the authority and the Supabase tables should be limited to user-facing records, if they are needed at all.
- **Payment checks (#231):** the Cloudflare Cron port reuses the existing Gmail sender. The Express route `/api/admin/check-payments` still exists in `api/_server.ts`, and `vercel.json` still schedules it every 2 minutes. Until Vercel is retired, two schedulers would run the same check. Disable one of them as part of the cutover.
- **Analyzer queue consumers:** #234 and #235 change the same consumer worker files (`workers/analyzer-queue-consumer.ts`, `workers/staging-job-service.ts`), plus the production wrangler configs. Both are in the merge set and must land in that order.
- **Official forms (#237) and the legal engine (#232):** both reference court form metadata. The official-forms registry is the form source. #232 should consume it, not keep its own list. Check this before the legal assistant is enabled.
- **Stale and deprecated configs:** `wrangler.analyzer-queue-consumer.jsonc` is marked deprecated and inert. Do not attach queues from it.

## 4. Merge order (recommended)

No merge into `main` is proposed. All merges go to `engineering/integration`, after review.

1. **#236** host-neutral operator messages. Small, no behaviour change. Retarget to `engineering/integration` (already the base).
2. **#227** APP_ENVIRONMENT label. Retarget from `migration/cloudflare-staging-20261029` to `engineering/integration`. Label only; do not set the flag in production.
3. **#228** audit docs. Its base is `main`. Retarget to `engineering/integration`, or merge as docs-only with Chris's approval.
4. **#229** recovery of PR #134/#135 (partial). Review what is still missing against the audit before merging.
5. **#230** foldable findings (results page). Independent UI change. Check print and export after merge.
6. **#234** per-environment Supabase binding. Must land before #235.
7. **#235** route Supabase readers through the resolver. Retarget to `engineering/integration` once #234 has merged. This PR is what makes the guard test pass for the existing code.
8. **#233** ported routes. Fix the `_express-port-auth.ts` direct read first. Gmail admin routes remain unported.
9. **#237** court forms registry (read-only). Fix the `official-forms` direct read first. Form 33B.1 is intentionally unmapped (169 controls, all UNRESOLVED).
10. **#231** payment-check cron. Keep disabled until Gmail OAuth secrets exist and a test payment passes on staging.
11. **#232** legal engine. Last. It is 66 files and about 75,000 lines, feature-flagged, not mounted. Migrations stay in `migrations_pending_approval/` until approved.

After each merge: rerun `tsc --noEmit` and the full Vitest suite. The target is zero failures.

## 5. Migrations and environment bindings

### Supabase

- Production project: `qboidsfpjuxeqtfotryj` ("cyfsa-navigator live").
- Staging project: `nxfhvebzzobegubefcda` ("cyfsa-navigator-staging").
- `supabase/migrations/` has 6 files. `supabase/migrations_pending_approval/` has 88 files. None of the pending migrations has been applied to production, and none should be until Chris approves each one.
- `create_legal_chatbot_tables.sql` (from #232) is pending. Apply it to staging only after the staging project is confirmed in writing (open blocker).
- Migration registry and binding checksums are in the open PR #195 (`docs(migrations)`, on `release/rc-20261127`). That branch is not part of this integration.

### D1

- `d1/legal-kb/0001_init.sql` is new in #232. No D1 database has been created in this audit. Creating one needs owner approval.

### Cloudflare bindings and secrets

- Production queue consumer (`wrangler.production-analyzer-queue-consumer.jsonc`) still points `STAGING_SUPABASE_URL` at staging. #234 changes this to a per-environment binding. Its production values are **unverified**. A read-only Cloudflare token is needed to check the deployed Worker variables.
- `limits.cpu_ms: 30000` in the production consumer requires a Workers Paid plan. The staging config records the account as Workers Free. The plan must be confirmed before any production deploy.
- R2 is not enabled. The official-forms template binding is a comment only.
- `APP_ENVIRONMENT`: do not set to `production` until #234, #235 and the guard fix are merged, and `PRODUCTION_SUPABASE_*` secrets are set by Chris.

## 6. Test status

| Check | Result |
|---|---|
| `tsc --noEmit` on combined trial | Pass |
| Vitest, combined trial | 6,465 passed, 656 skipped, 1 failed (guard test, section 2) |
| Individual PR Vitest runs | Not run per PR in this pass. The authors' reported numbers (for example #232: 6,340 tests; #233: 6,170 at an earlier commit) are from their threads and were not re-run here. |
| Staging verification of the legal assistant | Not done. `/api/v2/legal-chat` returns 503 until the D1 knowledge base is loaded on staging. |
| Cloudflare staging deploy of the combined branch | Not done |
| Playwright E2E | Not run (requires a deployed staging URL and credentials) |

## 7. Blockers (owner action needed)

1. Fix the two direct `STAGING_SUPABASE_*` reads (#233, #237). Engineering, not owner.
2. Cloudflare read-only API token (Pages, Workers Scripts, Queues, D1, Account Settings read; zone DNS and Workers Routes read) so the production consumer's variables and the Pages domain binding can be checked. Or Chris provides the values.
3. Workers plan (Free vs Paid) for `cpu_ms: 30000`.
4. Gmail OAuth client and refresh-token storage for #231 and the Gmail admin routes.
5. Repository secret `SONAR_TOKEN`, and turn off SonarCloud Automatic Analysis (coverage import).
6. OPA Coach free-path rate limit: approved in principle on 2026-12-04; defaults must be documented before production (#233).
7. Form 33B.1 human semantic mapping. The field map is 169 UNRESOLVED controls.
8. R2 enablement and bucket creation (official-forms templates, legal documents).
9. Vercel: disconnect the GitHub commit statuses and the `cyfsanavigator.com` domain on the legacy project only after the Cloudflare Pages domain binding is confirmed.
10. Live LLM cost cap ($5 proposal). Required before any paid model call on the legal assistant.
11. Confirm `nxfhvebzzobegubefcda` is staging before the chatbot tables are applied there.

## 8. Open PRs outside this integration set

About 90 other open PRs point at `main`, `release/rc-20261127`, `devin/*` branches, or older Cloudflare/Vercel branches. Most are superseded or belong to an earlier stream. Examples: #112–#122 (main-based drafts), #128–#144 (analyzer recovery), #187–#217 (payment migrations D, E, F, G, P, and the refund ledger, which are marked "not applied"). Recommend a triage pass with Chris: close, or keep as reference, rather than merging any of them into `engineering/integration`.

PR #64 (Fast/Deep tabs) is not in the open list. The audit says its work exists only on `feat/analyzer-results-redesign`. Confirm that branch is preserved before any cleanup.

## 9. Recommended next steps

1. Apply the two guard fixes (#233, #237) on their own branches, then rerun the combined trial. Target: zero failures.
2. Retarget #227, #228, #235 to `engineering/integration`, as described in section 4.
3. Chris decides on the owner blockers in section 7, in the order listed.
4. Staging deploy of the combined branch to `cyfsa-navigator-git-staging`, then E2E and smoke tests. Only after that, request production approval.

## 10. Not covered in this report

These items from the same directive were not done in this pass: privacy-conscious analytics implementation, the full OPA Coach bypass review, and an independent check of the court form versions against the live Ontario index. Each needs its own work item. #237 states that its forms were fetched on 2026-12-04, but that was not re-verified here.

## 11. Update: combined tree (branch `claude/combined-integration-20261204`, commit 5bdb826, 2026-12-04 evening)

Built from `origin/engineering/integration` (27a0c351) plus PRs #227, #228, #229, #230, #231, #232, #233, #234, #235, #236, #237, #239, #240, #241. That is 14 PRs, 83 commits ahead of the base. Local branch only for merges; pushed as a dev branch, not merged anywhere.

| Check | Result |
|---|---|
| Merges | 13 clean. #237 conflicted once in `functions/api/_supabase-target.ts` and the generated eval fixture. Resolved to the integration versions. The #237 head (b58e2c6) already routes through the environment guard, so the earlier direct-read failure is gone. |
| `tsc --noEmit -p .` | Pass |
| Vitest (full) | 7,207 tests: 6,550 passed, 656 skipped, **1 failed** |
| Playwright e2e (`e2e/`, stubbed backend, local Vite) | 17 of 17 passed |
| Supabase guard test (#235) | Pass. No function reads `STAGING_SUPABASE_*` outside the resolver. |
| Dependency audit (prod) | 3 advisories: `ws` 8.0.0–8.22.2 (high), `dompurify` (high), `websocket-driver` (critical). `package-lock.json` is identical to base, so these are pre-existing. `npm audit fix` cleared two of them but removed dev dependencies from the lockfile, so it was reverted. Needs a targeted upgrade. |

### Failing test (needs owner decision)

`src/components/admin/AdminConsole.test.tsx`: "loads the overview ... never stores anything in browser storage" asserts `localStorage.length === 0`. PR #241/#239 adds `setInternalAnalyticsExcluded(true)` in `AdminConsole.tsx`, which writes one boolean key (`INTERNAL_KEY`) so admin browsers stay out of campaign analytics. The key holds no personal or case data. The test's stricter assertion was not changed here. Recommendation: keep the flag and narrow the test to "no credentials or case data in browser storage". Owner: analytics thread (#239/#241).

### Owner-action list (single consolidated list)

1. Decide the admin analytics flag versus the strict storage test (section 11 above). Recommended: narrow the test.
2. Cloudflare read-only token, or the production consumer's variable values.
3. Workers plan (Free vs Paid) for `cpu_ms: 30000`.
4. Gmail OAuth client and refresh-token storage (#231, Gmail admin routes).
5. `SONAR_TOKEN` repo secret; turn off SonarCloud Automatic Analysis.
6. OPA Coach limits: approved as configurable development defaults (30/15 min per account, 60/15 min per IP, 20 files, 200,000 characters per file, 1,000,000 total). Confirm before production.
7. Form 33B.1 human semantic mapping (169 controls, all UNRESOLVED).
8. R2 enablement and bucket creation.
9. Vercel: disconnect the commit statuses and domain after the Cloudflare binding is confirmed.
10. $5 live LLM cap. Required before any paid model call.
11. Confirm `nxfhvebzzobegubefcda` is staging before chatbot tables are applied there.
12. Approve a targeted upgrade of `ws`, `dompurify` and `websocket-driver` (production dependencies, lockfile change).
13. Confirm PRs #226 (main-based privacy analytics) and #239 are not both kept. #226 duplicates #239's purpose.

### Not covered by this update

The wider directive also covers D1 provisioning, the Interac e-Transfer payment flow, the Case Workspace end-to-end run, the legal assistant features, and the analytics dashboard. Those belong to their own threads and are not verified here.

_Generated by [Claude Code](https://claude.ai/code)_

## 12. Update: PR #242, #243 and dependency fix (2026-12-04 late evening)

- **Combined tree** `claude/combined-integration-20261204` (commit f8121b9) now includes #242 (flagged Interac confirmation, default off), #243 (case document delete and saved-documents controls) and the dependency branch. Conflicts were additive: the API route map, the Vitest include list and one import in `_case-documents.ts`. `tsc --noEmit` passes.
- **Vitest (combined):** 7,239 tests: 6,582 passed, 656 skipped, 1 failed. The failure is the AdminConsole storage assertion from section 11, unchanged.
- **Playwright e2e (combined):** 19 of 19 passed on the local harness, including the new case-workspace spec from #243.
- **Dependency advisories:** draft PR #245 (`claude/dependency-advisories-20261204`) pins `ws` 8.23.1, `dompurify` 3.5.1 and `websocket-driver` 0.8.3 through npm overrides. `npm audit --omit=dev` reports 0 vulnerabilities. Dev dependencies are unchanged. Vitest on that branch alone: 6,127 passed, 0 failed.
- **Owner item 12 is now a review item:** approve or reject #245. After merge, run the PDF export path on staging, because dompurify and ws moved to new major lines.
- **Vercel statuses** on this PR (`Account is blocked`) are the legacy checks already explained. They are not this PR's failure.
