# CYFSA Navigator — Consolidation & Draft-Branch Handoff (2026-12-12)

- **Production baseline (`migration/cloudflare-staging-20261029`):** `21307f39` (preserves `#275`, `#277`, `#278`).
- **Guardrails upheld:** Draft branches only; no merges, deployments, live DB migrations, plan upgrades, paid calls, secret writes, external sends, article publication, PR closures, or Navigator One changes. Feature flags remain off; receipts remain manual; `#171` and S-34 production changes remain held pending tested limits and owner approval.

## Draft Branches & PRs Preserved in Private Repo

| PR | Branch | Exact SHA | Scope | Local + CI Verification |
|---|---|---|---|---|
| **#281** (open) | `devin/1797094827-fix-official-forms-500` | `9b41af28` | Replace Cloudflare-rejected `redirect: 'error'` with `redirect: 'manual'` (fail-closed on non-2xx) across Official Forms, FCA, Professional Workspace, free-tool auth, and Matter Access + static guard + redirect/auth tests | `tsc` + 11/11 route tests; real Wrangler/workerd confirmed `/api/official-forms` 200 OK & 302→503 (`evilHits=0`), `/api/professional-workspace/matters` 401, `/api/matters/:id/access-events` 401; FCA returned 503 (`ANALYZER_DISABLED`, flags off — qualified, not counted as 401). CI: 6/6 real checks passed (`test`, `verify`, `browser`, `SonarCloud`, `SonarCloud Code Analysis`, `Devin Review`); only 3 obsolete Vercel checks failed. |
| **#282** (draft) | `devin/1797096085-fix-case-actions-404` | `c3fe9da0` | Native Cloudflare Pages Functions handler (`functions/api/_case-actions-handler.ts`) + dispatch in `functions/api/matters/[[path]].ts` fixing live 404 on `/api/matters/:matterId/case-actions/*` while preserving access-grant routes, auth, matter membership, owner/reviewer `lawyer_notes` isolation, cross-matter checks, and analyzer provenance invariants | `tsc` + 30/30 targeted Vitest tests (7 new case-actions route/lifecycle/security tests). CI: 5/5 real checks passed (`test`, `verify`, `browser`, `SonarCloud`, `SonarCloud Code Analysis`); only 3 obsolete Vercel checks failed. |
| **#283** (draft) | `devin/1797096641-partial-refunds-draft` | `fb4f123f` | Clean rebase of partial refunds (Migration H, originally `#217`) onto `migration/cloudflare-staging-20261029` resolving 3 conflicts (`admin/[[path]].ts`, `AdminConsole.test.tsx`, `MIGRATION_RELEASE_REGISTER.md`), preserving exact cents, idempotent `refund_key`, no double reversal, manual e-Transfer receipts, and no live migration | `tsc` + 90/90 admin/refund tests. Resolves `#217`'s 6.6% Sonar duplication **without weakening `.sonarcloud.properties`**: `SonarCloud`, `SonarCloud Code Analysis`, `verify`, and `browser` passed (`test` completing). |
| **This branch** (draft) | `devin/1797096955-granted-credits-and-cpu-ms` | See commit | Offline regression tests for pre-Migration-E `granted_credits` fallback (`42703` & `PGRST204` + fail-closed double-failure/302) and live executor Free-plan `cpu_ms` / standard output / checkpoints / 4-run cap invariants + this durable handoff doc | `tsc` + targeted Vitest (`cloudflare-supabase-paid-session.test.ts`, `cloudflare-worker-config-isolation.test.ts`). |

## Integrated Candidate Comparison (`#279` vs `#280`)

- **#279** (`82d2e9ff`, draft, mergeable vs `21307f39`): Single integrated Navigator candidate (chat, Binder, voice, free single-doc demo: Quick + Forensic + single-doc Final, paid multi-doc FCA). Already contains `#266`, `#267`, `#273`, `#274`. Offline qualification on `#279` passed: **233/233** (free-demo, spend-cap, entitlement, FCA) and **106/106** (page-source, concurrency, rate-limit, persistent-rate-limit, job-budget).
- **#280** (`1dd9dcf8`, draft, mergeable vs `21307f39`): Navigation restore touching 6 files; overlaps `#279` in 6 files and **conflicts in `src/App.tsx`**. Do not bulk-merge `#280` — manually reconcile any still-needed `src/App.tsx` nav fix into `#279` if desired.

## 21-PR Devin Reconciliation Against `21307f39` & `#279`

| PR | State | Head SHA | Verdict & Evidence |
|---|---|---|---|
| `#281` | OPEN | `9b41af28` | **Required (ready):** Fixes live `/api/official-forms` HTTP 500 + 10 `redirect: 'error'` sites; 6/6 real CI passed. |
| `#274` | OPEN | `3f0f5310` | **Superseded by `#279`:** Ancestor of `#279` (`82d2e9ff`). Do not revive independently. |
| `#273` | OPEN | `e635cb14` | **Superseded by `#279`:** Ancestor of `#279`. Do not revive independently. |
| `#267` | OPEN | `0a30a56e` | **Superseded by `#279`:** Ancestor of `#279`. Do not revive independently. |
| `#266` | OPEN | `0a0343a0` | **Superseded by `#279`:** Ancestor of `#279`. Do not revive independently. |
| `#220` | OPEN | `67e7230e` | **Superseded by `21307f39`:** `git diff` across all 9 files = 0 diffs vs `21307f39`. |
| `#219` | OPEN (conflict) | `34dfda59` | **Held unpublished (unique):** 5 `/learn` articles (`learnArticles.ts`, `LearnArticlePage.tsx`, `sitemap.xml`). Keep unpublished pending legal & owner policy review. |
| `#218` | OPEN | `e3330637` | **Superseded by `21307f39`:** `git cherry` confirms all 4 commits (`printExport` endmatter + a11y) are already in `21307f39`; 0 diff on `printExport.ts` / `printExport.endmatter.test.ts`. |
| `#217` | OPEN | `6fcf48da` | **Superseded by draft `#283` (`fb4f123f`):** Original targeted `release/rc-20261127` and failed SonarCloud (6.6% duplication); `#283` ports it cleanly onto `migration/cloudflare-staging-20261029` with SonarCloud green. |
| `#206` | CLOSED | `d1673772` | **Closed by owner (0 unique commits vs `21307f39`):** Ancestor of `21307f39`. Do not reopen. |
| `#194` | CLOSED | `71f5b681` | **Closed by owner (0 unique commits vs `21307f39`):** Ancestor of `21307f39`; free-demo policy replaced by `#279` (Quick + Forensic + single-doc Final). Do not reopen. |
| `#191` | CLOSED | `dd9993bd` | **Closed by owner (0 unique commits vs `21307f39`):** Ancestor of `21307f39`. Do not reopen. |
| `#187` | CLOSED | `063d30bc` | **Closed by owner (0 unique commits vs `21307f39`):** Ancestor of `21307f39`. Do not reopen. |
| `#181` | CLOSED | `6f8d876a` | **Closed by owner (0 unique commits vs `21307f39`):** Ancestor of `21307f39`. Do not reopen. |
| `#175` | CLOSED | `767162b9` | **Closed by owner (0 unique commits vs `21307f39`):** Ancestor of `21307f39`. Do not reopen. |
| `#164` | OPEN (conflict) | `067446ab` | **Obsolete bulk bundle (36 conflicting diffs):** Stale `2026-11-27` launch-prep PR; 8 unique historical test/config files (`shared/analyzerDeadlines.ts`, `freeScan*.test.ts`, etc.) remain preserved on branch if ever cherry-picked selectively. Do not bulk-merge. |
| `#144` | CLOSED | `cf0a5814` | **Closed by owner (0 unique commits vs `21307f39`):** Ancestor of `21307f39`. Do not reopen. |
| `#143` | CLOSED | `213e2572` | **Closed by owner (0 unique commits vs `21307f39`):** Ancestor of `21307f39`. Do not reopen. |
| `#142` | OPEN (conflict) | `efe29026` | **Superseded subset + optional perf/cache draft:** Supersedes `#141`; 12/14 files already match `21307f39`. Remaining unique items are un-wired report cache migration + compact quote locator (`DEVIN-PERF-04`). Do not bulk-merge. |
| `#141` | OPEN (conflict) | `f47414c8` | **Duplicated by `#142`:** Strict subset of `#142`. Do not revive. |
| `#139` | OPEN | `8acee62e` | **Superseded by `21307f39`:** `git cherry` confirms both `DEVIN-P3-01` commits are already in `21307f39`; `verification-finding-identity.test.ts` is identical. |

## Documented Unverified Runtime Limits & Qualified Findings

- **Workers Free-plan `cpu_ms` limit (unverified at runtime):** `wrangler.staging-job-service.jsonc` (`cyfsa-analyzer-queue-consumer`) omits `limits.cpu_ms` because the Cloudflare Workers Free plan rejects explicit `cpu_ms` with API code `100328`. Actual runtime CPU ceiling on the deployed Free-plan executor cannot be confirmed via read-only API; `wrangler.production-analyzer-queue-consumer.jsonc` retains `cpu_ms: 30000` (not Free-plan compatible; requires Workers Paid upgrade). Standard forensic output (`ANALYZER_FORENSIC_OUTPUT` unset → `standard`), checkpoints (`ANALYZER_JOB_CHECKPOINTS="on"`), and the 4-run cap (`ANALYZER_MAX_JOB_CLAIMS="4"`) are preserved and verified by offline tests.
- **`granted_credits` pre-Migration-E fallback:** Confirmed still active in `functions/api/_supabase-paid-session.ts` (`42703` and `PGRST204` retry without `granted_credits`); covered by offline regression tests including double-failure and 302 fail-closed behavior.
- **FCA real-workerd auth check:** Returned HTTP 503 (`ANALYZER_DISABLED`) because `ANALYZER_ENABLED` remains off by policy; authenticated 401/200 behavior is verified in unit/Vitest tests with mocked auth.
- **Unsupported plan claims:** Any pricing/plan claims not backed by live enforced entitlements or tested limits remain qualified/omitted pending owner policy review.

## Unresolved Owner Decisions

1. **Production merges & promotions:** Approve merging `#281`, `#282`, `#283`, and `#279` (after optional manual `src/App.tsx` reconciliation from `#280`) in sequence.
2. **Database backup, restore verification & migrations:** Complete verified backup + restore test of `nxfhvebzzobegubefcda` before authorizing `P → D → G → C → F` (and `E → H` for partial refunds); keep `#171` / S-34 held until limits are tested.
3. **Cloudflare billing & GitHub cleanup:** Decide whether to upgrade to Workers Paid (to enable `limits.cpu_ms: 30000`) and R2 (Official Forms), and uninstall the obsolete Vercel GitHub App.
4. **Content & feature flags:** Legal/owner sign-off before publishing `#219` (`/learn` articles) or enabling `ANALYZER_ENABLED` / `LEGAL_CHAT_LLM_ENABLED` / Navigator v2 flags.
