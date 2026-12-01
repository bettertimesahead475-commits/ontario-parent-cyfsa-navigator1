# Session Handoff (read first after any restart)

Last updated: 2026-11-26 by Claude (backend); see `engineering/handoffs/claude-2026-11-26.md`.

## PRODUCTION (2026-12-01 UTC, Claude): deployed `b1d5484` from `release/rc-20261128`

- Pages production deployment `4af3de7a`. Rollback: `0cc59589` (commit `82dfe65`).
- Executor `cyfsa-analyzer-queue-consumer` version `bff45e40`. Rollback: `npx wrangler rollback d030585d-e453-4865-9ff5-cf8b01c6a088 --config wrangler.staging-job-service.jsonc`. The relay `fe359bd3` is unchanged.
- Executor vars:
  - `ANALYZER_JOB_CHECKPOINTS=on` (storage only, no migration);
  - `ANALYZER_MAX_JOB_CLAIMS=4`;
  - standard Forensic output, because compact and split/light failed Stage 2 quality;
  - `ANALYZER_JOB_LEDGER` off.
- **No `cpu_ms`:** the account is on Workers Free (API code 100328). Workers Paid is an owner decision.
- **No migrations applied:** no verified backup.
- **Smoke:** unauthenticated checks passed (home, health, status analyzerReady and forensicQueueReady, CSP, admin 401, job 401, free allowance 1+1). Signed-in paid smoke needs the owner (Google sign-in); the $2 allowance is unused.

## Task register: release completion directive (2026-11-28; Claude Code implements, the browser Claude reviews)

Branch `release/rc-20261128`, draft PR #214. Update this list in the same commit as the work it describes.

| # | Task | Status |
|---|---|---|
| T1 | Sync: `a6fd49f` (finding comparator and Stage 2 protocol) integrated | DONE (fast-forward) |
| T2 | Parallel verification per red-flag part (with `ANALYZER_FORENSIC_REDFLAG_PARTS=2`) | DONE (model: 33.1 s; chronology is next) |
| T3 | Chronology split with full document context (`ANALYZER_FORENSIC_CHRONOLOGY_PARTS=2`) | DONE (model 32.0 s; red-flag half + verification is the path again) |
| T4 | Selective Sonnet (`ANALYZER_FORENSIC_LIGHT_SECTIONS`; only overview, chronology, guidance, timeline; red flags, thresholds and verification enforced on Opus) | DONE (unmeasured) |
| T5 | Progressive rendering: honest progress label DONE; provisional content for queued Forensic NOT built (needs partial storage, a status-endpoint change and UI) | PARTIAL |
| T6 | Basic → Forensic reuse | AUDITED: no Basic section matches its Forensic counterpart; about 0 s gain on the critical path; not built |
| T7 | Read-only Cloudflare lineage, bindings and DB-target verification | DONE: prod `0cc59589`/`82dfe65`; DB `nxfhvebzzobegubefcda` verified from the live config; queue relay is max_concurrency 2; executor cpu_ms not verifiable |
| T8 | `rc-20261128-live-verify.sql` proven read-only (test: 3 statements, read-only transaction, catalog-only FROM) | DONE; owner runs it |
| T9 | Stage 2 protocol: arms, `--repeat`, offline `compare.ts`, cost (USD 11 rate card) | DONE; needs authorisation |
| T10 | Release-readiness report; deploy order and rollback IDs in MIGRATION_RELEASE_REGISTER step 6 | DONE (report delivered in session) |

Paid API runs, production deploys, live migrations, refunds and destructive operations all need explicit owner authorisation.

## State

- 2026-11-28 (Claude): single release candidate `release/rc-20261128` (worktree
  `C:\Users\pelki\Projects\cyfsa-worktrees\rc-20261128`), pushed. It integrates the perf recovery branch, the
  payments/free-trial train, the analyzer, test and DB-qualification PRs, the #194 corrections, the settlement sentinel, the
  Migration E/F fixes, polling outage tolerance, FORENSIC_SECTION_CONCURRENCY, and fixes from an independent review
  (free OCR repeat spend; queue run budget counted by claims). Not merged into it, on purpose: approve-refund-race and
  payments-g-p-d (superseded by the sentinel fix and the migration-P package) and refund-settlement-ledger (a new
  feature that needs an unapplied table). PostgreSQL suites run only in CI (`postgres:16`), and their results for this
  RC haven't been checked yet because gh isn't authenticated. Nothing is deployed and no migrations are applied.
  - Update: draft PR #214 is open (base `engineering/integration`). At `2caf113`, CI and both Cloudflare workflows are
    green: 6,245 passed, including every PostgreSQL and PostgREST suite. Two PostgREST tests that reproduced fixed bugs
    now assert the fixes.
  - The owner authorised a USD 5 Stage 1 comparison. It is blocked because no Anthropic key is available outside
    Cloudflare secrets. The harness and plan are in `eval/paid-comparison/` and
    `engineering/reviews/paid-comparison-budget-20261128.md`.

- 2026-11-26: review branch `engineering/claude-review` (c38d59a, 3781275) holds the 847c4e0 corrections and the
  pending quote-hit SQL fix. Not merged, not pushed. Commit isolation: `FILE_OWNERSHIP.md` ("Worktree and commit rules").
  Skipped-test register: `engineering/SKIPPED_TESTS.md`.

- Production (2026-11-27, Devin lead engineer): deployment `0cc59589` / commit `82dfe65` (release round 2: PRs #147-#160). Rollback: `4c902955` (commit `b9617a8`). Smoke: /api/health 200, /api/status analyzerReady+forensicQueueReady true, CSP present, home 200, Google sign-in popup opens, /api/admin/session 401. Signed-in synthetic extraction passed on production (owner harness, analyzer calls blocked, $0): native PDF 3,070 chars, DOCX 3,071, TXT 3,067 extracted and sent as `textContent`. The owner test account's cabinet is capped at 20 files; free a duplicate synthetic copy before rerunning the harness, or uploads are refused with "maximum allowed limit of 20 files". A push to the production branch auto-creates a production deployment that stays `queued: idle`; create the real one with the manual POST.
- Previous: deployment `7c144cf7` / commit `be46ad7`.
  Executor Worker `d030585d` (rollback: `npx wrangler rollback 4cd2181f-d7de-46a2-a523-61f6b4984052 --config wrangler.staging-job-service.jsonc`).
- `engineering/integration` = baseline + these control documents.
- Inference budget remaining ≈ $0.40 (no paid runs today).

## Antigravity: start here

1. Worktree: `C:\Users\pelki\Projects\cyfsa-worktrees\antigravity-frontend` (branch `engineering/antigravity-frontend`,
   based on the production baseline + control documents). Do not work in other worktrees.
2. Read `MASTER_PLAN.md`, `FILE_OWNERSHIP.md`, `API_CONTRACTS.md`, then your tasks in `TASK_REGISTER.md` (T-10..T-13).
3. Visual baselines: capture against https://cyfsanavigator.com (production `7d57b59b`). Your branch's Cloudflare preview
   (`https://engineering-antigravity-frontend.cyfsa-navigator-git-staging.pages.dev`) renders the UI, but its APIs are inert
   (placeholder secrets), so use it for visual checks only.
4. Do not deploy to production, change pricing, colours, typography, layout or navigation, or spend inference budget.
5. Hand off in `engineering/handoffs/antigravity-<date>.md` on your branch.

## Codex: start here

Worktree `C:\Users\pelki\Projects\cyfsa-worktrees\codex-security` (branch `engineering/codex-security`). Task T-14.
Write tests under `tests/security/` and findings under `engineering/security/`. Do not edit production code, do not
call production with real customer data, do not use AI budget.

## Push (if the agent shell cannot authenticate, run these yourself)

```
git -C C:\Users\pelki\Projects\ontario-parent-cyfsa-navigator1 push origin engineering/integration engineering/claude-backend engineering/antigravity-frontend engineering/codex-security baseline/prod-20261125-b141293
```
