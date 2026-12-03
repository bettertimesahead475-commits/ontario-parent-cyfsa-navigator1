# CYFSA Navigator — engineering progress (resume here)

Branch: `fix/parent-report-20261201` (remote recovery branch). Last pushed checkpoint: `fcaf776`.
Integration: `engineering/integration` fast-forwarded to `fcaf776`. Draft PR #222 to `main` runs CI.

### 2026-12-02 release-gate status (commit 9243fce, PR #222)
- Browser harness: 4/4 passing locally on `9243fce` (`npm run test:e2e`, Edge). The earlier Playwright
  `webServer` timeout was a slow first Vite start; with a warmed server on port 4273 the run completes in ~9 s.
  The four journeys cover the assessment panel only. They do NOT yet cover the full customer workflow
  (sign-in gate, case selection, document presence, sync queue state, PDF/HTML download). That is open.
- CI on PR #222: `test` job passed (449 files passed, 2 skipped). All `*.pg.test.ts` suites execute there
  (PostgreSQL 16 service, `CREDIT_PG_URL` set). `verify` job passed. Its skip of the PG suites is expected
  (no PG URL in that job).
- CI: SonarCloud Code Analysis FAILED with 33 open issues on the PR (e.g. a super-linear regex at
  `functions/api/_case-assessment.ts:302`, a critical `S2871` in `src/utils/caseWorkspace/caseReview.ts`).
  Not fixed in this pass. Quality gate must be addressed or accepted by the owner before promotion.
- Vercel checks: obsolete per `engineering/RELEASE_CHECKLIST.md`; ignored.
- Follow-up in this pass: Sonar fixes committed as `9066cae` and `03319c4` (unawaited promises, locale sort,
  regex rewrites, PowerShell helper names, a11y roles on card headers, `App.tsx` nav links). A default-parameter
  rewrite briefly broke `trimCharacters` partial-sides semantics; restored and covered by the full regression.
- Playwright harness: the webServer was started in `e2e/`, which has no `index.html`, so readiness never passed.
  Fixed (`c1b7a9e`): server starts from the repo root on `127.0.0.1`; Edge is used only when present. 4/4 pass
  with no manual server.
- Full regression on `03319c4`: 426 files passed, 25 skipped; 6,106 tests passed, 655 skipped; `tsc` clean.
- Still open: Sonar items deliberately left for owner review (see the PR for the rescan): two focusable scroll
  regions (`LearnArticlePage.tsx`, `CYFSAGuideTab.tsx`, S6845), `sonar-register.mjs` PATH (S4036, developer script),
  and three regex heuristics. The full customer-workflow browser journey is NOT yet built (upload, analyze,
  sync queue, multi-document, timelines, downloads, account isolation).

### 2026-12-02 checkpoint
- `b6e727a`: bounded model-call failures (per-source-set limit, per-account cooldown, system breaker), exception cap
  narrowed to reservation-missing, page-numbered PDFs, live memory-only warning, legacy localStorage inspect and delete.
- `fcaf776`: authenticated browser harness (`npm run test:e2e`), four journeys passing, dev-serve-only Firebase stub.
- Runbook: `engineering/runbooks/PRODUCTION_BACKUP_FOR_RELEASE.md` (owner-run dump, storage verification, restore rehearsal).
- Open, owner action: full production dump and restore rehearsal; storage download and MD5 check; two migrations (not
  applied); private bucket; Cloudflare deployment. Open, engineering: restore fixture coverage for the eight form suites;
  confirm the `*.pg.test.ts` suites execute in CI on PR #222.
- Read-only finding: identities in `payments`, `navigator_paid_sessions`, `analyzer_jobs` and `free_usage` have no
  `accounts` row. Preserve them; do not create or delete account rows as part of this release.
Production: NOT promoted. Cloudflare is the production host. The staging-named Supabase project is the
actual production database. Nothing in this file authorises a production migration, bucket, deployment,
paid AI call or purchase.

## Standing rules (from the owner)
- Preserve the working Basic Review and Forensic Deep Scan analyzers (baseline `627f51e`, `engineering/PRODUCTION_BASELINE.md`).
- Do NOT integrate the uncommitted analyzer-limit reductions (chronology 25→15, contradictions 8→5, thresholds 6→4, timeline 6→4). They are preserved in `pr-preserved/` in the main checkout (untracked, not committed).
- No paid AI calls in tests. Mock model responses only.
- Never publish legal text that is not verified. Withhold it instead.
- Never trust client-supplied account, case or entitlement identity; resolve on the server.

## Verified state (checked directly, not from earlier reports)
- Test suite last run: 416 files, 5,982 tests passing; `tsc --noEmit` clean.
- Migration SQL: `supabase/migrations_pending_approval/create_navigator_case_items.sql` now parses and
  passes 15 PGlite tests (fixed in `a538b82`; the corruption was in `b9ad258`).

## Disconnection audit (what is NOT yet connected to the app)
These were checked with grep against `src/` and `functions/`:

| Module | Used by app code? | Status |
|---|---|---|
| `CaseActionWorkspace` (case create/select) | yes (`App.tsx`) | connected |
| `CaseItemsPanel` + `CaseReviewSections` (points, inconsistencies, open items, status) | yes | connected |
| `syncAnalysisToWorkspace`, `attachOriginalToWorkspace` | yes (`DocumentAnalyzerTab.tsx`) | connected, fire-and-forget (see gaps) |
| `aggregateCaseTimeline` (deterministic timeline) | yes | connected |
| `buildSourcePacket` (`caseSourcePacket.ts`) | **no** (tests only) | DISCONNECTED |
| `validateCaseAssessment`, `buildParentView`, `buildProfessionalView`, `paidRunDecision` (`caseAssessment.ts`) | **no** (tests only) | DISCONNECTED |
| `FinalCaseAssessment.tsx` UI | yes, but calls the OLD paid route `functions/api/final-case-assessment.ts`, which reads its own source store, not case documents, and keeps the fixed five-section schema | DISCONNECTED from case documents |

## Known gaps (to fix, in order)
1. **Final Case Assessment: server route now built and tested offline; UI not yet wired (see Exact next action).** Original requirement: a server route
   `POST /api/workspace/cases/:matterId/assessment` that: resolves the verified account; checks matter
   ownership; loads only that matter's live documents and their stored extracted text; builds the packet
   with `buildSourcePacket`; checks `paidRunDecision` (explicit request + entitlement + no earlier run for
   this packet fingerprint); calls the model through an injected generator (tests inject a mock); validates
   with `validateCaseAssessment`; stores the report with its source references. Then the UI shows the parent
   view and the professional view, with download controls.
2. **Attachment is fire-and-forget.** The directive requires recovery after interruption. Plan: a durable
   local queue (like the analysis sync queue) for pending attachments, flushed on next load, plus a visible
   status line ("Saved to case" / "Waiting to save" / "Could not save — retry").
3. **Page capture is marker-based only.** Documents without `[Page N]` markers are flagged, not guessed.
4. **Retention is not enforced by a schedule.** `retain_until` is never read. Plan: a scheduled Cloudflare
   Cron route that lists expired documents and runs the same deletion path, with tests; disclose the period to users.
5. **Case archive** is deferred (schema change).
6. **Manual timeline confirmation** has no component test.
7. **Legal citations:** e-Laws returned HTTP 403 to every fetch. Anchors are unverified and not linked.
   Quotations are checked only against `legal-reference/` (a local copy) and must not be called independently verified.
   Decision pending from owner: keep the learn articles published or withhold them. Per the owner's standing
   rule, unverified legal content should be withheld.
8. **No browser end-to-end test yet.** Needed: sign-in → create case → upload → analyze (mocked) → attach → populate → upload second → assessment (mocked) → download both reports.

## Current blockers (require owner authorization; not started)
- Applying `create_navigator_case_items.sql` to the production database (needs verified backup first).
- Creating the private `case_documents` bucket.
- Cloudflare production deployment and promotion of this branch.
- Any paid AI test.

## Exact next action
1. DONE: `CaseAssessmentPanel` (`src/components/CaseAssessmentPanel.tsx`) is mounted in the case workspace beside the
   case items. It loads the saved report only when opened, asks for confirmation before the paid POST, shows the
   parent view and the professional brief, and downloads either as standalone HTML (print to PDF). Tests:
   `CaseAssessmentPanel.test.tsx` (5), `assessmentExport.test.ts` (4).
   The legacy `FinalCaseAssessment.tsx` (old `/api/final-case-assessment` store, mounted in the analyzer tab) is still
   there with its own tests. Retiring it needs owner approval.
2. Check the panel at phone width in the browser (16px gutter, no horizontal scroll) using synthetic data only.
3. Then items 2 to 8 below, in order.

## MCP audit (2026-12-01)
Recorded in `CLAUDE.md`. Working: GitHub (`gh`), Supabase reads, Cloudflare reads, Cloudflare docs, browser.
Not connected: Firebase (no MCP or CLI; server-side token checks only). Vercel MCP is obsolete and not to be used.
Blocker for the owner: the production Supabase project (`cyfsa-navigator live`) returned a password authentication
error (28P01) to a migration listing. Production project identity is unconfirmed: the staging-named project is
assumed to be production in the repo notes.

## Assessment route (built offline, not deployed)
- `functions/api/_case-assessment.ts`, route `functions/api/workspace/cases/[matterId]/assessment.ts`.
- Attempt is claimed in `navigator_case_assessments` before any credit is reserved (unique per matter and
  SHA-256 packet digest). Failure releases the credit and marks the claim `failed`. A saved report is
  settled, never regenerated. A `running` claim older than 15 minutes is reclaimed.
- Migration `create_navigator_case_assessments.sql` (+ `.down.sql`) is PENDING OWNER APPROVAL, not applied.
- Tests: `api/case-assessment.test.ts` (14, fake REST/store/RPC/model) and
  `api/migration-case-assessments.test.ts` (PGlite, 8). Full suite passes with
  `NODE_OPTIONS=--no-experimental-webstorage` on Node 26: 418 files, 6,007 tests; `tsc --noEmit` clean.
- Caveat: the fake PostgREST implements only the filters this route uses. Verify the `or=(...)` claim
  filter and the unique insert against the staging project before release.
- Superseded (2026-12-01): a saved report whose reservation is `released` or `missing` is now settled to
  `completed` and delivered without a charge (`settleGenerated` in `functions/api/_case-assessment.ts`). Only an
  `unavailable` settlement keeps the row `generated` (503). This is an owner decision: see
  `engineering/PRODUCTION_READINESS.md`, open item 5.

## Recent commits (this branch)
- `a538b82` fix migration sha256 check; PGlite migration tests
- `aa407c0` fewer false positives in cross-document review
- `233cbba` attach originals, page text, deletion cascade, assessment model
- `f5b9ed8` withdraw unverified e-Laws anchors
- `eb0ac88` readiness report (not ready)

## Parent-report recovery directive (f9e3), 2026-12-01
Offline work for items 1-10 is complete on this branch. Nothing is deployed, migrated, or tested with paid AI.
Full status, evidence and owner decisions: `engineering/PRODUCTION_READINESS.md`. Retention draft:
`engineering/RETENTION_POLICY.md`.

- 1 Legacy assessment consolidated: `POST /api/final-case-assessment` returns 410 `ASSESSMENT_MOVED_TO_WORKSPACE`
  before any lookup, credit or model call. Reads and the read-only panel remain. Tests:
  `api/final-case-assessment-consolidation.test.ts`, `src/components/FinalCaseAssessment.*.test.tsx`.
- 2 Settlement reconciliation: compare-and-set `generated` to `completed`; stale claims release first. Tests:
  `api/case-assessment.test.ts` (22).
- 3 Browser E2E: public pages checked at 375px and 1024px. Authenticated journey not built (needs a mocked
  sign-in and mocked-AI harness).
- 4 Analysis sync: durable IndexedDB queue with duplicate prevention, backoff, visible failure, retry, and legacy
  localStorage migration. Tests: `src/utils/caseWorkspace/durableQueue.test.ts`, `syncClient.test.ts`.
- 5 Retention: automatic deletion disabled (`enforce: true` required, no caller). Cron Worker removed.
  Disclosures revised. Tests: `api/case-retention.test.ts`.
- 6 Legal articles: withheld per the earlier decision. No change.
- 7 Database documentation: runtime database `nxfhvebzzobegubefcda` confirmed from the deployed Worker. Pages
  binding for `cyfsa-navigator-git-staging` is NOT verified (owner to confirm in the dashboard). No credential
  was read or changed.
- 8 PDF: embedded Unicode font, no ASCII conversion; unsupported glyphs shown as `[U+XXXX]`. Text layer verified;
  raster inspection not done. Font licence text still to be confirmed (`public/fonts/NOTICE.txt`).
- 9 Skipped tests: classified in the readiness report. Eight real-artifact form suites skip everywhere because
  their sandbox fixtures are absent. This is an open coverage gap.
- 10 This section and the readiness report.

Open authorizations (not requested or performed): migrations `create_navigator_case_items` and
`create_navigator_case_assessments`, storage bucket, retention enforcement, deployment, paid AI testing.

## Directive f9e3, second pass (after 10026a0), 2026-12-01
- Font licensing resolved: Liberation Sans replaced by Noto Sans Latin (SIL OFL 1.1, @fontsource/noto-sans 5.3.0).
  Licence text and hashes in `public/fonts/LICENSE-NotoSans.txt` and `public/fonts/NOTICE.txt`. PDF tests pass.
- Historical report reads no longer require an active Pro session (owner-only check). Generation still requires Pro.
  Revoked sessions no longer block reads of one's own saved report; to be confirmed against purchase terms.
- Settlement exceptions: report delivered on ledger unavailable, released or missing reservation; cost recorded once in
  `navigator_settlement_exceptions`; 2 exceptions in 30 days pause new assessments before any reservation.
  Pending migration updated (not applied). Tests: `api/case-assessment.test.ts`, PGlite constraints in
  `api/migration-case-assessments.test.ts`.
- Not done in this pass: authenticated browser E2E, rasterised PDF inspection, skipped real-artifact fixtures, queue
  security review, Pages binding verification (see `engineering/PRODUCTION_READINESS.md`).

## Customer-journey checkpoint (2026-12-02)
- Browser journey harness: `e2e/customer-journey.spec.ts` (9 serial tests) plus the existing `e2e/case-assessment.spec.ts`
  (4). Synthetic documents, in-memory PostgREST fake (`e2e/backend.ts`), mocked AI. Result: 13 passed on two consecutive
  local runs (`CI=1`, port 4290). Covers sign-in, case creation, upload, automatic analysis, workspace population, second
  document with cross-document inconsistency, Final Case Assessment with parent and professional downloads, sign-out and
  sign-back-in recovery without a second charge, duplicate upload, cross-account isolation (403/404, anonymous 401),
  interrupted sync recovery, transient analysis retry.
- Not covered: the timeline and outstanding-requirements views are not asserted (mock data carries no dates; the
  cross-document timeline lives on the analyzer page). Documented gap, not a passing check.
- Edge crash (`0xC0000005`) after the download test is handled by awaiting `html.path()` and closing the page. Root cause
  not fully understood. Bundled Chromium (CI `browser` job) has not been run.
- CI: `browser` job appended to `.github/workflows/ci.yml` (commit 9e67aea). YAML parser not available locally; structure
  checked by inspection only. It is verified when GitHub runs it.
- Full vitest on the pre-journey commit 03319c4: 426 files passed, 25 skipped; 6,106 tests passed, 655 skipped. Not
  re-run after the journey commits; treat as the last full run.
- Not verified in this checkpoint: SonarCloud rescan on the latest commit, PostgreSQL CI on the latest commit, PR #222
  status. Local port 4273 was held by a stale process (PID 63056) from an earlier manual Vite start; not killed.
- Remaining owner actions are unchanged: database and storage backup, production migrations, private bucket
  `case_documents`, Cloudflare Pages binding check. See `engineering/RELEASE_CHECKLIST.md`.

## Final release verification (directive f9e3, 2026-12-02)
- Harness: 17 of 17 pass locally (4 case-assessment, 13 customer-journey, of which 4 are new: Basic + Deep, dated timeline,
  outstanding requirements with source documents, parent and professional views). Two consecutive runs on the final code
  passed (after the last Sonar fix). Commit `9e8fd24` added the tests; `cd492bc` added the Sonar fixes.
- Engineering fix found by the timeline test: the cross-document timeline was rebuilt from a stale document list, so a
  document that finished while another was analysed was dropped. Now rebuilt from current state (`DocumentAnalyzerTab.tsx`).
- Full vitest on the final code (after `cd492bc`): 426 files passed, 25 skipped; 6,106 passed, 655 skipped. `tsc --noEmit` clean.
- SonarCloud PR #222 (scan on `8b087ec`): quality gate ERROR on reliability (S4822, fixed in `cd492bc`), security
  (S6505/S8543 in ci.yml, S8707 in check-staging-results, S4036 in sonar-register; fixed in `cd492bc`), and duplicated lines
  3.9% (threshold 3%). The duplication gate is NOT fixed. Largest new-code contributors: `shared/legalVerificationPipeline.ts`
  (1,110 duplicated lines), `src/utils/statuteReference.ts` (505), `shared/casAccountabilityLibrary.ts` (289),
  `src/data/formRegistry.ts` (219), `DocumentAnalyzerTab.tsx` (218). Migration P (`supabase/migrations/20261110004740_preserve_monthly_renewal.sql`)
  is checksum-pinned in the register and must not be edited to satisfy analysis.
- GitHub Actions: status page reported a major outage for Actions while this was run. No workflow run exists for any
  commit after `c29be24`. The browser job, the PostgreSQL job and the Sonar rescan for `cd492bc` are therefore unverified.
- Runbooks written: `engineering/runbooks/OWNER_RELEASE_CHECKLIST.md` (backups, migrations, bucket, deployment) and
  `engineering/runbooks/PRODUCTION_RELEASE_SEQUENCE.md` (gates, order, rollback).
- Known limitation: the Windows Edge crash (`0xC0000005`) is not root-caused. The harness is stable on Edge locally; the
  Chromium job is unverified.

## CI browser job (2026-12-02)
- Run 46940670644 (0297eec): browser job failed at the Chromium install step. ubuntu-latest is Ubuntu 26.04, which Playwright 1.59.1 does not support for Chromium dependencies. Fixed by pinning the runner to ubuntu-24.04 (commit 7960de7). Not yet confirmed green on GitHub.
- The test job (including PostgreSQL service) passed on 0297eec.
- Sonar quality gate on PR 222 still ERROR (duplicated lines), as recorded above.

## CI and Sonar state after browser pin (2026-12-02, continuation)

- GitHub Actions run 46942113799 on `dc165f7`: `test` success, `browser` success (Ubuntu 24.04 Chromium job confirmed green).
- Run 46941282654 on `879d374`: `CI` failure (superseded by `dc165f7`; not investigated further).
- SonarCloud PR #222 on `dc165f7` (analysis 2026-12-02 18:38 UTC): gate ERROR. Conditions: security rating 3 (one open
  vulnerability, S8707 in `scripts/check-staging-results.mjs`), duplicated lines 3.86% (3,001 of 77,826 new lines; limit 3%).
- Fix for S8707 committed as `3ed95cf`: the staging checker reads only the fixed name `staging-results.json` from a closed list.
  Local check: the valid report passes, `../secret.json` and `/etc/passwd` are rejected. Sonar and CI for `3ed95cf` not yet observed.
- Duplicated lines by file (new code): shared/legalVerificationPipeline.ts 1110, src/utils/statuteReference.ts 475,
  shared/casAccountabilityLibrary.ts 289, shared/complianceMatrixEngine.ts 180, src/components/CASRightsLimitsTab.tsx 134,
  pending migrations 131+130+59, supabase/migrations/20261110004740_preserve_monthly_renewal.sql 102 (checksum P),
  shared/parentAssistanceLibrary.ts 99, scripts/sql regression files 118, others under 80.
- Narrow exclusion analysis: excluding the applied immutable migration P removes 102 lines (3.72%). Excluding every
  migration and scripts/sql removes about 540 lines (about 3.2%). Neither clears the 3% gate, so the gate needs
  consolidation of the repeated legal authority data in shared/legalVerificationPipeline.ts and related files (about 700
  duplicated lines to remove). Not yet done.

## Legal reference consolidation and quotation audit (2026-12-02, directive f9e3, continuation)

- Baseline regression: `api/legal-reference-baseline.test.ts` with snapshot `api/fixtures/legal-reference-baseline.json`
  (209 verified authorities, 83 bundled statute entries, 20 CAS rules and 9 pathways, quotation fingerprints).
- Single source: the bundled CYFSA text now lives in `shared/cyfsaBundledText.ts`. `src/utils/statuteReference.ts`
  re-exports it, so its public API is unchanged.
- Quotation audit against `legal-reference/CYFSA_full_text_2026-06-24_consolidation.txt`:
  - 13 quotations did not match the bundled text and were replaced by it: sections 74(1), 74(2), 74(3), 93(1), 94(2), 98(1),
    105(5), 113(1), 113(2), 114, 116(1), 116(4), 125(1). Examples: 113(1) and 116(1) used wording that is not in the bundled text.
    Counsel has not reviewed these changes.
  - Section-level entries 74 and 81 are now built from the bundled subsections they quote, joined with "...". Their earlier text
    carried a misquoted phrase in 81(7) and an unmarked gap in 81.
  - Every other CYFSA quotation is checked fragment by fragment against the bundled file by the baseline test.
- Still open: the SonarCloud duplicated-lines gate. Duplication is repeated object-literal structure in the authority tables,
  which SonarCloud counts even when the values differ. A legitimate fix needs an owner decision (see the readiness report).
- Environment note: on Node 26, `npx vitest run` needs `NODE_OPTIONS=--no-experimental-webstorage`. The browser harness
  fails identically on unchanged `dc165f7` on this machine (Windows Edge path), so it is not caused by this change.

## Parent report plain-language pass (PR #223, branch presentation/parent-report-plain-language)

- Scope: presentation layer for Basic Review, Forensic Deep Scan and Final Case Assessment (screen, PDF, HTML). Frozen candidate 91c6d7f untouched.
- Done: plain parent headings and labels; plain glosses for legal terms (quotations never changed); Final Case Assessment parent labels, title and disclaimer; Forensic Deep Scan "At a glance" list; safeguards kept (statute warning passed through, internal-match caveat, UNCONFIRMED quotations).
- Prompt: targeted parent-facing output-style wording in `api/services/analyzerPrompts.ts` (Grade 6 to 8 target, short sentences, meaning of each finding, CAS claim / evidence / missing / parent action, rights before statute, no repetition). Statutory warnings, disclaimer, schema keys and token budgets unchanged.
- Offline verification only: saved synthetic exports (`eval/parent-report-fixture/output`) with readability ceilings (quick 8.5, forensic 8.8, final 7.5 Flesch-Kincaid proxy, excluding quotations and citations).
- NOT VERIFIED: the revised prompt's live output. No paid AI call was made (no spending authorized). The analyzer's output under the new wording, and whether it reaches Grade 6 to 8, must be checked on one real run when budget is approved.
- Grade 6-8 target: not met by the offline proxy for Basic Review (about 8.4) and Forensic Deep Scan (about 8.8); the reduction depends on the live prompt output above.
