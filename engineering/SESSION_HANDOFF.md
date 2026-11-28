# Session Handoff (read first after any restart)

Last updated: 2026-11-26 by Claude (backend); see `engineering/handoffs/claude-2026-11-26.md`.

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
