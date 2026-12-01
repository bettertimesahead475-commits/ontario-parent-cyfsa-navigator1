# CYFSA Navigator — Case workspace: production readiness report

Branch: `fix/parent-report-20261201` (pushed to origin at `f5b9ed8`).
Status: **not ready for production.** Offline development is substantially complete. The release
decisions and the blockers below need the owner's authorization. Nothing here has been deployed, and no
production database or paid AI call was made.

## 1. Completed (offline, tested)

| Area | What works | Evidence |
|---|---|---|
| Branch consolidation | Fix branch contains `engineering/integration` and the baseline `627f51e` in full (392 commits ahead, 0 behind). | `git merge-base --is-ancestor` checks |
| Analyzer-to-case sync | Basic and Deep points saved to the case with document, page and paragraph; duplicates prevented; conflicts kept, not overwritten. | `analysisToWorkspace`, `_case-items`, route tests |
| Cross-document review | Possible inconsistencies across documents: same person, same event, different dates or accounts. Labelled "needs review"; never "proven". Both sides keep document, page, paragraph and quotation. | `caseReview.test.ts` (16 tests) |
| Open items | Taken only from what documents state: court requirements, Society requests, suggested actions, analyzer gaps, questions, deadlines. A later silent document never closes or adds an item. Parent marks completed, disputed, outstanding or no longer applies. | `caseReview.test.ts`, `CaseReviewSections.test.tsx` |
| Deterministic timeline | The paid timeline call was removed from completion; the timeline is built from stored analyzer chronology. | `timelineAggregation.test.ts` |
| Paid manual timeline | Confirmation dialog states the AI cost and document count before running; duplicate starts refused. | Code review; **no component test** (see limitations) |
| Original attachment | The original upload is kept with the case when an analysis completes; never uploaded again by the parent; identical content not stored twice; never blocks the analysis. | `attachOriginal.test.ts` (6 tests) |
| Page-level text | `[Page N]` markers split into pages and paragraphs; source packet S1…Sn with document, page, paragraph. | `pageText.test.ts`, `caseSourcePacket` tests |
| Retention and deletion | Deleting a document removes the bytes and the extracted text, then its derived points and their sync records; points from other documents are kept. Failed byte removal keeps the record for retry. | `cloudflare-case-documents.test.ts` (14 tests) |
| Migration | Case tables, constraints, duplicate prevention, live-document uniqueness, cascades, deny-by-default for non-owner roles, rollback and re-apply all tested against PGlite. | `api/migration-case-items.test.ts` (15 tests) |
| Final Case Assessment model | Full category set; validator rejects unknown or invented citations, unknown categories and quotations not in a cited source; verified facts need an exact quote. Parent view keeps every point; professional view keeps everything. | `caseAssessment.test.ts` (15 tests) |
| Paid-run guard | Runs only with explicit parent request, entitlement, and no earlier run for the same packet. | `caseAssessment.test.ts` |
| Workflow | Chained offline pipeline: analyzer output → points → review → packet → mocked assessment → views → guard. | `caseWorkflow.integration.test.ts` (7 tests) |
| Analyzer preservation | Reduced-limit changes were **not** integrated. Preserved as a patch and copy in `pr-preserved/` in the main checkout. | `pr-preserved/uncommitted-reduced-analyzer-limits.patch` |

Full suite at the last run: **416 test files, 5,982 tests, all passing**; typecheck clean.

## 2. Defects found and fixed during this work

- **Corrupted migration SQL.** The sha256 CHECK in `create_navigator_case_items.sql` had been damaged
  by a text-replacement step and would not have parsed. It was committed in `b9ad258` (pushed now for the
  first time) and fixed in `a538b82`. The PGlite test would have caught it. The migration had never been applied.
- **Fragile cross-document matching.** Points were compared on topic and word overlap alone, so two
  different people's statements could be paired, and the same event with two date formats could be missed.
  Fixed in `aa407c0` with person and date checks, and tests for each false-positive case.
- **Learn-article anchors.** The `BK…` anchors were recorded as "read from the official page", but they
  did not resolve when checked. The claim is withdrawn in `f5b9ed8`.

## 3. Remaining limitations (not done)

1. **Parent and professional report screens.** The two views exist as functions and are tested, but they
   are not yet shown in the Final Case Assessment screen.
2. **Final Case Assessment is not wired to case documents.** The existing paid route reads its own source
   store and keeps the fixed five-section schema. The new model is ready to replace it once the owner approves
   the paid path. No paid run was made.
3. **Page capture is by marker only.** Pages are recovered from `[Page N]` markers in stored text. The
   extraction does not store per-page text objects, so a page with no marker is treated as page 1 and flagged.
4. **Retention periods are not enforced.** `retain_until` exists in the schema but no job reads it.
   Deletion is manual (by the parent), and no automatic expiry has been built.
5. **e-Laws verification failed.** `ontario.ca` returned HTTP 403 to every fetch from this environment. Quotations
   were checked only against the local copy in `legal-reference/`. Section links now go to the statute page, not
   to anchors. The owner must decide whether the articles stay published until the official text is confirmed.
6. **Supabase-only behaviour is untested.** PGlite does not provide `auth.uid()`, storage buckets, or the
   `anon`/`authenticated` grants. These must be tested on the staging project before release.
7. **No end-to-end browser or HTTP test.** The workflow test chains the modules, but the UI, the Cloudflare
   routes and the database were tested separately, not together.
8. **Manual timeline confirmation has no component test.** It was reviewed by code only.
9. **Uncommitted analyzer-limit changes are parked.** They reduce chronology 25→15, contradictions 8→5,
   thresholds 6→4 and timeline 6→4. They are not integrated, as instructed.
10. **Archive is deferred** (needs a schema change, per earlier instruction).

## 4. End-to-end test results

- Offline workflow (`caseWorkflow.integration.test.ts`): **7 of 7 pass.** It covers analyzer output to points,
  the date conflict between two synthetic documents, open items from the court requirement and the records
  request, a valid mocked assessment, rejection of an invented citation, the paid-run guard, and stable identity on retry.
- Not run: a live end-to-end run through the browser, the Cloudflare functions and the staging database.

## 5. Migration and rollback results (PGlite, dev-only)

- Up migration applies cleanly; RLS enabled on all three tables.
- Constraints reject unknown kinds, verifications, analysis modes, malformed hashes, zero page numbers,
  unknown parent statuses, oversized or unlisted documents.
- Duplicate points in one matter are refused; the sync's `ON CONFLICT DO NOTHING` adds nothing on retry.
- A same-point, different-wording row is kept as a conflict linked to its original.
- A live document cannot be stored twice in one matter; after deletion the same content can be uploaded again.
- Deleting a matter removes its points, syncs and documents. Deleting an account removes only its own rows.
- A non-owner role sees no rows until policies are written (deny by default).
- Rollback drops only the three tables; re-applying restores them.

Dependency: `@electric-sql/pglite` 0.6.1, development only, added to `devDependencies` with a lockfile update.

## 6. Security and privacy verification

- Case routes resolve the account from the verified identity, check matter ownership, and scope every query by account.
- Original files are stored in a private bucket with owner-only download, `Content-Disposition: attachment`,
  `nosniff` and `no-store`. Their content types are checked against the bytes, and sizes are capped (15 MB).
- Document identifiers and the storage paths are never returned in listings.
- Parent notes and statuses never change analysis fields.
- Test fixtures are synthetic. No customer data was used or stored.
- Not yet verified: the private-bucket policy on the real project, and the retention controls against real data.

## 7. Deployment instructions (do not run until authorized)

1. **Back up** the staging-named (production) database and confirm the backup is restorable.
2. **Apply** `supabase/migrations_pending_approval/create_navigator_case_items.sql` once, after backup, and check that
   the three tables exist with RLS enabled.
3. **Create** the private storage bucket `case_documents` with public access off. Do not create it as public.
4. **Deploy** the Cloudflare functions from this branch. The required environment variables already exist:
   `STAGING_SUPABASE_URL` and `STAGING_SUPABASE_SERVICE_ROLE_KEY`.
5. **Verify** with a synthetic account only: create a case, run an analysis, check the point appears, upload
   and delete a synthetic document, and check the points are removed.
6. **Rollback** if needed: `create_navigator_case_items.down.sql` drops only the three tables. Remove the
   stored objects from `case_documents` separately, after confirming the backup.

## 8. Expected operating costs

- **Development dependency:** none at runtime. PGlite is not shipped to production.
- **Analyses:** unchanged. Basic Review and Deep Scan remain paid per run, as before.
- **Timeline:** the automatic paid call is removed. The manual build is paid and asks for confirmation first.
- **Final Case Assessment:** paid per run, only on explicit parent request with entitlement. Not yet wired to case documents.
- **Storage:** originals up to 15 MB each are kept in the case bucket. Cost depends on the storage plan and volume.
  Not measured.
- **Database:** three small tables with indexes. Not measured.

## 9. Genuine blockers and decisions needed

1. **Authorization to apply the migration** to the staging-named (production) database, after backup.
2. **Authorization to create the private `case_documents` bucket.**
3. **Decision on the learn articles:** keep them published with unverified anchors removed, or unpublish them until
   the official e-Laws text can be confirmed. The earlier instruction was to keep unverified articles unpublished.
4. **Decision on the reduced analyzer limits** in `pr-preserved/`: keep them parked, or review them separately.
5. **Decision on the paid Final Case Assessment path:** whether to wire the new model to case documents, and to
   authorize a single paid test. No paid run has been authorized.
6. **Staging verification** of the Supabase-only behaviour (section 3, item 6) before release.
