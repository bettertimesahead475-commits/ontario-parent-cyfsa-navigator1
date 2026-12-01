# CYFSA Navigator — engineering progress (resume here)

Branch: `fix/parent-report-20261201` (remote recovery branch). Last pushed checkpoint: `eb0ac88`.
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
1. **Final Case Assessment is not connected to case documents.** Needs a server route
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
Implement item 1 above (server route + tests with a mocked generator), then connect the UI. Keep the
paid path unreachable from tests.

## Recent commits (this branch)
- `a538b82` fix migration sha256 check; PGlite migration tests
- `aa407c0` fewer false positives in cross-document review
- `233cbba` attach originals, page text, deletion cascade, assessment model
- `f5b9ed8` withdraw unverified e-Laws anchors
- `eb0ac88` readiness report (not ready)
