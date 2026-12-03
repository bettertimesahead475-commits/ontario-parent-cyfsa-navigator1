# Production readiness report: consolidated

Branch `fix/parent-report-20261201`. Offline work complete through commit `fcaf776`. Integration branch
`engineering/integration` fast-forwarded to `fcaf776`; draft PR #222 to `main` opened to run CI. **Not released.** No
migration, bucket, secret, deployment or paid AI testing has been performed.

## Update 2026-12-02 (release candidate)

| Gate | Status | Evidence |
|---|---|---|
| Full regression (vitest) | Passed before the E2E commit: 426 files, 6,103 tests, 25 files skipped; `tsc` clean | Scratchpad log; re-run on the final candidate pending |
| Authenticated browser harness | Built and passing: 4 journeys (generate and reopen with no second charge; invalid output and three-attempt limit; breaker pause; account cooldown) | `npm run test:e2e`, commit `fcaf776`. Real app in Edge, real route handlers, in-memory database, scripted model, synthetic owner |
| Stub isolation | Production build checked: no stub markers in output | `vite build`, grep for stub identifiers returned nothing |
| Model-call cost controls | Implemented: per-source-set limit 3, per-account cooldown 30 min after 3 model-output failures, system breaker 5 failures / 10 min (auto-closes), credit released on every failure | `api/case-assessment.test.ts` (cost controls block, 11 tests). Owner approved the thresholds as initial, configurable values |
| Reservation-missing exception cap | Pauses new work after 2 in 30 days; other exception reasons never pause | Owner approval conditional on no unfair blocking of legitimate customers; this is the one to watch in review |
| Page numbers on PDFs | Every page footed "Page n of N" | Helper is unit tested; drawn footer not visually checked yet |
| Memory-only queue warning | Live warning with retry; shows only when items are waiting | `CaseSaveStatus.test.tsx` |
| Legacy localStorage queue | Inspected and deleted only on the customer's click; never sent or assigned | `durableQueue.test.ts`, `CaseSaveStatus.test.tsx` |
| Production DB read-only snapshot | Counts and digests taken. Identities referenced by existing rows, but no `accounts` rows | Scratchpad manifest |
| Production DB full dump and restore rehearsal | **Not done. Owner action** | `engineering/runbooks/PRODUCTION_BACKUP_FOR_RELEASE.md` |
| Storage backup (108 objects) | **Not verified. Owner download pending** | Runbook Part B |
| Migrations (`create_navigator_case_items`, `create_navigator_case_assessments`) | **Not applied** | Pending approval; the assessment migration now includes `attempts`, `failure_class`, `failure_code` |
| Private storage bucket | **Not provisioned** | — |
| PostgreSQL suites in CI | **Running** on PR #222 (CI workflow in progress at time of writing) | `gh run list`; confirm the `*.pg.test.ts` suites report executed, not skipped |
| Real-artifact fixtures (8 form suites) | **Not restored.** Need owner-supplied blank forms or synthetic fixtures | `engineering/SKIPPED_TESTS.md` |
| Cloudflare deployment | **Not performed.** Gated on all rows above | `engineering/RELEASE_CHECKLIST.md` |

Independent review of the cost controls (2026-12-02), findings and dispositions:
- Fixed: rolling 30-minute cooldown alone allowed about 48 model-output failures a day; now a daily cap of 6 per account
  in 24 hours, blocked until enough failures age out. A release that cannot be confirmed leaves the attempt running with
  its reservation, so nothing is orphaned or double-charged; the stale-claim path releases it. A validator fault on the
  model's answer is counted as a model-output failure, not upstream.
- Residual, accepted for this release: upstream (model call) failures are capped only by the system breaker, so one
  account can keep the breaker open during an outage. Owner decision: infrastructure failures must not penalise customers.
- Residual: an attempt whose process stops mid-call is only recovered by the 15-minute stale-claim path and is not counted
  as a failure. Bounded, and no charge results.
- Residual: the breaker and cooldown reads are not atomic with the claim, so simultaneous requests can overshoot the
  limit by the number of concurrent requests. Bounded.
- Deployment order: the assessment migration must be applied before the new code. Until then the route fails closed with 503
  and no charge.

Known exposure: Vercel status checks on PR #222 fail with "Account is blocked". The checklist treats Vercel as obsolete
and nothing is deployed through it, so these failures do not gate the release.

Owner decisions taken on 2026-12-02: thresholds approved as initial values; reservation-missing cap approved with the
safeguard that legitimate infrastructure failures and ledger inconsistencies must not unfairly block paying customers;
migration additions approved; Firebase identity findings accepted; no evidence may be altered to overcome an analysis
failure, and the product must never ask a customer to do so.

## Verification (this change)
- `npx tsc --noEmit -p .`: clean.
- Full suite, `NODE_OPTIONS=--no-experimental-webstorage npx vitest run`: 425 files passed, 25 skipped
  (6,067 tests passed, 655 skipped).
- Browser smoke, built app (`vite build`, `vite preview`), public pages at 375px and 1024px: no horizontal page
  overflow. The built-in browser was stopped after the check. The authenticated journey was not run (see item 3).
- PDF text layer checked via pdf.js extraction of a generated synthetic report. Raster inspection not done.

## Status by directive item

| # | Item | Status | Evidence / what remains |
|---|------|--------|-------------------------|
| 1 | Consolidate Final Case Assessment | Done, offline | Legacy UI is read-only history (matters, saved report, PDF/redacted export, link to Case Workspace). Legacy `onRequest` answers POST with 410 `ASSESSMENT_MOVED_TO_WORKSPACE` before any lookup, credit or model call. Reads keep the existing Pro gate (asserted by existing security tests). `handleAssessment` is retained for its tests and is unreachable from the app. |
| 2 | Idempotent settlement reconciliation | Done, offline | `settleGenerated` moves `generated` to `completed` by compare-and-set; GET returns saved reports with `pendingSettlement`; stale claims release their reservation before reserving again, and are not reclaimed if release cannot be confirmed. Tests: 22 in `api/case-assessment.test.ts`. |
| 3 | Browser E2E, desktop and mobile | **Partly done** | Smoke checks above on public pages. Not done: authenticated customer journey (sign-in, case, upload, analysis with mocked AI, assessment with mocked AI, PDF). That needs a mocked Firebase sign-in and a harness; the existing `tests/devin` browser harnesses drive the live production site and are not suitable. |
| 4 | Analysis sync queue | Done, offline | Analysis syncs now use the same IndexedDB-backed durable queue as attachments (key by analysis id, backoff, 8 attempts, visible failed state, retry). No cap, so nothing is dropped. Old localStorage entries migrate once; an unreadable legacy value is kept. Tests: `durableQueue.test.ts`, `syncClient.test.ts`. |
| 5 | No automatic 365-day deletion | Done | Enforcement disabled: `runRetentionSweep` does nothing without `enforce: true`; uploads write no `retain_until`; cron Worker and wrangler config removed; disclosures revised. Draft policy: `engineering/RETENTION_POLICY.md` (owner decision). |
| 6 | Withheld legal articles | Done (decision already made) | No change in this item. |
| 7 | Production DB documentation | Done, with one open check | Runtime database `nxfhvebzzobegubefcda` confirmed by the deployed analyzer Worker. Stale production statement corrected. **Pages binding not verified**: see Open items. |
| 8 | Inspect PDFs, no ASCII conversion | Done, with a limitation | Embedded Unicode font (Noto Sans Latin, SIL OFL 1.1, `public/fonts`, via `@pdf-lib/fontkit` 1.1.1; replaced Liberation Sans on 2026-12-01, see Font licensing below). Characters are kept as written; anything the font cannot draw appears as a visible `[U+XXXX]` code, never silently substituted. Verified by extracting the PDF text layer (quotations, dashes, ellipsis, names and legal references intact). Visual raster inspection was **not** possible here (no PDF rasteriser; the viewer tool has no allowed folder). |
| 9 | Review of 25 skipped test files | Done (analysis) | See the table below. One real gap: eight real-artifact form suites depend on a sandbox path that is not in the repository or in CI. |
| 10 | PROGRESS and this report | Done | `engineering/PROGRESS.md` updated; this report. |

## Directive f9e3 progress (after commit 10026a0)
- **Historical reports (item 3):** the legacy report read no longer requires an active Pro session; only the verified
  matter owner is checked. Generation still requires Pro. The Case Workspace read already had no plan check. Revoked
  paid sessions also no longer block reads of one's own saved report, which is a policy choice the owner should confirm
  against purchase terms (see open items).
- **Settlement exceptions (item 2):** a saved report that cannot be settled legitimately (ledger unavailable, reservation
  released, or missing) is still delivered at once, marked pending where relevant, and its cost is recorded once in
  `navigator_settlement_exceptions` (unique per report). An account with 2 exceptions in 30 days cannot start a new
  assessment; this check runs before any reservation. Tests: `api/case-assessment.test.ts`,
  `api/migration-case-assessments.test.ts` (constraint checks). Migration still pending owner approval.
- **Font licensing (item 4):** see the section below.
- **Not done in this pass:** authenticated browser E2E (item 5), rasterised PDF inspection (item 6), skipped real-artifact
  fixtures (item 7), queue security review (item 8), Pages binding verification (item 9).

## Font licensing
- Liberation Sans 1.07.4 (bundled in pdfjs-dist 5.4.296 `standard_fonts`) carried a version string from the 1.x line,
  while its bundled licence text was OFL 1.1 for the 2.x line. These could not be reconciled from the files, so the
  fonts were replaced.
- Replacement: Noto Sans Latin 400 and 700 (WOFF), from `@fontsource/noto-sans` 5.3.0, Noto Project Authors 2022,
  SIL OFL 1.1, no Reserved Font Name. Licence text: `public/fonts/LICENSE-NotoSans.txt`. Hashes and provenance:
  `public/fonts/NOTICE.txt`. Latin coverage only; characters outside it show as `[U+XXXX]`.

## Skipped test files (25), classified
- **Real PostgreSQL suites (`*.pg.test.ts`, about 21 files, including `tests/devin/*.pg.test.ts`):** conditional on a
  PostgreSQL admin URL, which CI provides (`.github/workflows/ci.yml`). Legitimate local exclusion. Confirm the CI run
  reports them as executed, not skipped, before release. The exact per-file split was not re-verified in this pass.
- **`api/services/creditStaging.test.ts`:** staging Supabase only, run by `staging-credit-verification.yml`.
  Legitimate; requires the staging credentials in that workflow.
- **Real official-form artifact suites** (`docxFieldInventoryRealArtifacts`, `officialFormRealArtifactIntegration`,
  and the `form8b*`, `form14a`, `form33c`, `form351a` semantic-map suites, roughly 8 files of the 25): they read
  `/root/.claude/uploads/...`, which is absent from this repository, this machine and CI, so they skip everywhere.
  **Not legitimately excluded: this is coverage that is not running anywhere.** Action: supply the official form
  files as pinned, hashed fixtures (or have CI fetch them from an approved location), then remove the skip.
  Not restored in this change because the files are not available here.

## Open items for the owner (consolidated authorization request)
1. **Pages binding (item 7).** Project `cyfsa-navigator-git-staging` serves `cyfsanavigator.com` and
   `www.cyfsanavigator.com`. It has `STAGING_SUPABASE_SERVICE_ROLE_KEY` set, but the CLI cannot show the plain-text
   `STAGING_SUPABASE_URL`. Please confirm in the Cloudflare Pages dashboard (Settings, Environment variables,
   Production) that it names `nxfhvebzzobegubefcda`. Also consider why the production domains sit on a project named
   "git-staging". No credential was read or changed.
2. **Migrations, not applied:** `create_navigator_case_items`, `create_navigator_case_assessments` (and down scripts).
3. **Storage:** the `case_documents` bucket and private access are not provisioned.
4. **Retention policy:** approve or amend `engineering/RETENTION_POLICY.md`. Until then no automatic deletion runs.
5. **Settlement policy (item 2):** a saved report whose credit is `released` or `missing` is delivered without a
   charge. That is the chosen customer-protective default. Confirm it, or specify a different rule.
6. **Legacy write API:** `handleAssessment` remains in the codebase (its tests call it directly). The public route
   refuses writes. Decide whether to delete the write code once the legacy tests are retired.
7. **Fonts:** resolved in engineering (Noto Sans, SIL OFL 1.1, see "Font licensing"). No owner decision needed.
8. **Real-artifact fixtures** (item 9): provide pinned copies of the official forms.
9. **Authenticated E2E** (item 3): approve a mocked sign-in and mock-AI harness to be built next.
10. **Deployment:** none performed. Any deployment, migration or paid test needs the consolidated authorization.

## Known limitations
- The sync queue and the case-assessment settlement are tested with fakes (a fake PostgREST and a fake RPC layer;
  the queue tests use the memory job store, not a real IndexedDB). Verify against staging and a real browser before
  release.
- Concurrency is tested with `Promise.all` in one process, not across real Workers instances.
