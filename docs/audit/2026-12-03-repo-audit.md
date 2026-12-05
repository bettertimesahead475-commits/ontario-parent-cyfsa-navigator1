# Repository audit — 2026-12-03

Scope: `bettertimesahead475-commits/ontario-parent-cyfsa-navigator1`, all 329 remote branches fetched, PRs #64, #134, #135, and a search for the standalone Python legal engine. Read-only: no merges, pushes to other branches, deployments, or database changes were made.

## 1. Branch topology

| Ref | Tip | Relationship | Notes |
|---|---|---|---|
| `origin/main` | `e2bbc76` | Base for all branches | 571 files. Vercel-era. No `functions/`, no `wrangler*`, no `CLAUDE.md`. |
| `origin/engineering/integration` | (2026-12-03) | 875 commits ahead of main | **Most complete line.** 1,311 files, 74 `functions/` modules, 7 wrangler configs, `CLAUDE.md`. Contains `b1d5484`. |
| `origin/release/rc-20261128` | (2026-11-30) | 817 ahead of main | Release candidate. 1,193 files. |
| `origin/migration/cloudflare-staging-20261029` | `b1d5484` | 816 ahead of main | Cloudflare Pages Functions work. **Strict ancestor of `engineering/integration`.** |
| `origin/feat/analyzer-results-redesign` | `472e4c2` | PR #64 head | 468 files. Branched from main. Only place the separate Fast/Deep tabs exist. |

Finding: the Cloudflare migration branch is already included in `engineering/integration`, which carries roughly 60 more commits. The production-release directive named `b1d5484` as the base. **Recommendation: base new work on `origin/engineering/integration`, not `b1d5484`.** This needs a quick check that integration does not regress anything on the migration branch before it is adopted (not yet done).

## 2. Open pull requests

| PR | Head → base | State | Content | Covered by integration? |
|---|---|---|---|---|
| #64 | `feat/analyzer-results-redesign` → main | Draft, open, last updated 2026-10-13 | Separate Fast and Deep scan views, collapsible findings. Two commits (`45c9267`, `472e4c2`), +206/−46 across 4 files. | **No.** Patch-equivalent commits are absent from integration. `src/` on integration contains no Fast/Deep tabs. |
| #134 | `ccr-c091e3a7-gwzsq0` → main | Draft, open, 2026-11-25 | Bounds Deep Scan by a deadline; clearer AI credit-exhaustion errors. One commit (`ffbf6fd`). | **No** (patch not present on integration). |
| #135 | `ccr-c091e3a7-cf-duedate-fix` → `genspark/forensic-analyzer-recovery` | Draft, open, 2026-11-21 | Fixes ISO due-date parsing rejected by doubled regex escapes. Three commits (`60452bd`). | **No** (patches not present on integration). Base branch `genspark/forensic-analyzer-recovery` was not inspected. |

Finding: #64, #134 and #135 contain outstanding work that has not been integrated into the main line. #135 targets a branch that is not on the main line at all, so it should be re-targeted or folded into the integration line after review.

## 3. Feature-by-feature: strongest current implementation

| Feature (directive §2) | Strongest location found | Status |
|---|---|---|
| Basic / Fast Scan | `engineering/integration` (analyzer via `functions/api/_analysis-jobs.ts`, `_document-extraction.ts`, queue contract) | Functional on integration. Separate Fast tab UI is only on PR #64. |
| Forensic Deep Scan | `engineering/integration` (`_durable-analysis-jobs.ts`, `_job-checkpoints.ts`, `_job-budget-generate.ts`) | Functional. Deadline bounding (#134) and due-date parsing fix (#135) not yet integrated. |
| Final Case Assessment | `engineering/integration` (`_case-assessment.ts`; `api/services/` FCA-related) | Present. Parallelised reads (`devin/1795813267`) closed/merged into integration lineage. |
| Lawyer Case Brief | Not individually verified in this pass | To be checked. |
| Official court form registry | `engineering/integration`: `api/officialFormRoutes.ts`, `api/services/officialFormRegistry.ts`, semantic field maps for forms 14A, 33C, 35.1A, 8B | Code present with tests. Live registry migration status on Supabase not verified here (see BLOCKERS). |
| DOCX generation / export | `api/services/docxFormPopulator.ts`, `officialFormExport.ts`, `officialCourtFormExportPreflight.ts` | Present with tests. Export safeguards must be preserved. |
| Persistent case management | `api/services/caseIntelligence*.ts`, `caseIntelligenceReview.ts`, `_case-documents.ts`, `_case-items.ts` | Present on integration. |
| Legal intelligence engine | TypeScript: `api/services/legalCorpus*.ts`, `legalAuthority.ts`, `legalSources.ts`, `legalVerificationPipeline.test.ts`, `matterLegalResearch*.ts`. Design docs: `MASTER_LEGAL_INTELLIGENCE_ARCHITECTURE.md`, `STAGE_6_*`. | Stage 6 M2-A through M2-E documented. Implemented in TypeScript, not Python. |
| Interactive AI assistant | Not located as a dedicated module in this pass | Likely pieces in `caseIntelligence*` and `matterLegalResearch*`. Needs a dedicated check. |

## 4. Python / FastAPI / SQLite legal engine (Phases 1–5)

- Searched all 329 remote branches for `.py` files containing `fastapi` or `sqlite3`: **no matches.**
- Only Python files in the repository are `engineering/qualification/ab/run.py`, `scripts/db/recovery.py`, and `tests/devin/upload/generate_fixtures.py`. None is the engine.
- The legal-intelligence material that does exist is TypeScript (Stage 6 documents). Several ("PHASE_2_CYFSA_INTELLIGENCE_ARCHITECTURE.md", "MASTER_LEGAL_INTELLIGENCE_ARCHITECTURE.md") describe the target architecture.
- **Conclusion:** the standalone Python prototype is not in this repository. It is a blocker for directive §3 until Chris supplies its location or source. Its eight regression suites cannot be rerun from here.

## 5. Cloudflare state (verified against repo, not against live hosting)

- `origin/main` contains no Cloudflare configuration. Production docs in the directive say Cloudflare is the host.
- `engineering/integration` has seven wrangler configs (pages, staging job service, analyzer queue consumer for staging and production, production preflight).
- Earlier notes (project memory, 2026-12-03 audit) report that `cyfsanavigator.com` is served by Cloudflare Pages from the staging branch. Not re-verified in this pass; the live check belongs to the sibling "Cloudflare hosting audit" thread.

## 6. Historical and superseded material

- Recent branch activity (2026-11-27 through 2026-12-03) is dominated by `devin/*` branches for migrations A–G, payments, refunds, email outbox and audits. Many are marked "not applied" in their titles. Treat them as unapplied database work.
- Closed PRs #213, #214, #215 and similar were folded into `engineering/integration` or superseded. Do not reopen them.
- `HANDOFF.md` on integration is largely historical (2026-09-21 Stage 9 closure, Windows-path references to a different repository). Use it as provenance only; `PROJECT_STATUS.md` replaces it as the current status.

## 7. Recommendations (for approval where marked)

1. Base the next feature branch on `origin/engineering/integration`. Do not base on `b1d5484`. (No approval needed: branch work.)
2. Integrate PR #64 onto the integration line (cherry-pick `45c9267`, `472e4c2`) and verify. Highest priority per the directive.
3. Port PR #134 (deadline bound) and PR #135 (ISO date fix) after confirming the base branch for #135 (`genspark/forensic-analyzer-recovery`).
4. Ask Chris to locate the Python legal engine source and its regression suites. Without it, §3 cannot be completed.
5. No merge to `main`, production deployment, or live-database migration without Chris's explicit approval.

## 8. Verification performed

- `git fetch origin --prune`: succeeded, 329 remote branches.
- Ancestry checks: `b1d5484` is an ancestor of `engineering/integration`; PR #134 and #135 heads are not ancestors of `engineering/integration`.
- Patch-equivalence (`git cherry`): PR #64 commits: 2 unmatched; PR #134: 1 unmatched; PR #135: 3 unmatched.
- Python engine search: `git grep` on all branches for `fastapi|sqlite3` in `*.py`: no matches.
- Not run: test suites, staging smoke tests, live Supabase or Cloudflare checks.
