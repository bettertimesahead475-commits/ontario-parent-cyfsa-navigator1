# Production baseline and rollback point (2026-12-01)

Recorded before any further change. Do not overwrite working production analyzers without a verified comparison.

| Item | Identifier | Notes |
|---|---|---|
| Production branch (Cloudflare Pages) | `migration/cloudflare-staging-20261029` at `b1d5484` | Pages project `cyfsa-navigator-git-staging` serves cyfsanavigator.com |
| Pages production deployment | `4af3de7a` (built from `b1d5484`) | Live bundle `index-vKAG6KYe.js` matched this build |
| Executor Worker (queue consumer) | `cyfsa-analyzer-queue-consumer`, version `965ad657-766a-4e8c-a5a2-e4b89b0ca78a` | Deployed 2026-12-01 from hotfix worktree: production code plus commit `40b5f5f` (Forensic budget 290 s) |
| Executor rollback target | version `c0b43754-fc4b-4086-90d4-a09464539fb9` | Previous version, 25 Nov |
| Hotfix branch | `hotfix/forensic-budget-20261201` at `40b5f5f` | Pushed; not merged into the production branch |
| Recovery branch (not deployed) | `fix/parent-report-20261201` at `f6bc45c` | Based on `b1d5484`; 29 files changed; parent-first report, in-app PDF |

## Rules for any deployment from the recovery branch
1. Analyzer output (prompts, section caps, verification merge) changes what customers receive. It needs an offline regression pass on the synthetic fixtures and a reviewer read before deployment.
2. The executor's analyzer code is bundled from the production branch. Deploying the recovery branch to the executor changes Forensic behaviour and needs separate authorization.
3. Rollback for the Pages build: redeploy `4af3de7a`. Rollback for the executor: version `c0b43754`.

## Deep Scan `findings` field
`forensicPdfRenderer` prints a top-level `report.findings` when present. The current analyzer pipeline does not produce that field (only test fixtures set it). The parent view does not render it. No live report is affected by this, but the parent view should show it if a future output includes it.
