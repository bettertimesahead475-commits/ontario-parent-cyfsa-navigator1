# Production release sequence and rollback (Navigator)

Target: Cloudflare production (cyfsanavigator.com) and Supabase project `nxfhvebzzobegubefcda`. Owner checklist:
`engineering/runbooks/OWNER_RELEASE_CHECKLIST.md`. Migration register (authoritative for items A to G, P):
`engineering/MIGRATION_RELEASE_REGISTER.md`.

Production is conditionally authorised. It proceeds only when every gate in G0 holds. Each step stops the sequence if its
check fails. Nothing here runs paid AI, and no step deletes customer rows, documents, credits or payments.

## G0. Gates (all must hold before step 1)

1. The release commit is frozen. Record its SHA in the release notes. Everything below refers to that SHA.
2. GitHub Actions on that SHA: `CI` (jobs `test` and `browser`) passes. The `test` job runs the PostgreSQL 16 suites
   (`*.pg.test.ts`). `browser` runs the 17-test harness. Both must be green, not skipped.
3. SonarCloud quality gate for PR #222 on that SHA is `OK` (reliability, security, duplicated lines).
4. Local regression on that SHA: `npx vitest run` and `npx tsc --noEmit -p .` pass. The browser harness passes twice in a row.
5. Owner checklist B1 to B7 complete, with evidence recorded. Storage (B5) verified by MD5 against the eTag.
6. Owner written approval recorded for each migration you intend to apply (checklist M1 and M2).

## 1. Record the rollback targets

- Cloudflare Pages: note the current production deployment ID (checklist D1).
- Supabase: take the schema-only dump (B4) and keep the B2 dump. The B2 dump is the database rollback point.

## 2. Preflight (read-only, production)

Run only the read-only preflight files for each approved register item, in the dashboard SQL editor, and send the output
to engineering.

- G: `payments_service_role_review_update.preflight.sql` (must be `ok` before G is applied).
- P: `preserve_monthly_renewal_P.preflight.sql` (must be `ok`).
- D: `access_codes_one_redemption_per_reference.preflight.sql` (blocking rows must be `ok`; needs P applied first).
- F: `create_transactional_email_outbox.preflight.sql` (must be `ok`; no sends).
- Case items and assessments: no preflight file exists yet. Check that `navigator_matters` and `navigator_matter_members`
  exist, and that no table named `navigator_case_items`, `navigator_case_documents` or `navigator_case_assessments`
  exists. If any exists, stop and report to engineering.

## 3. Database migrations (in this order, one approval per step)

| Order | Item | File | Gate | Rollback |
|---|---|---|---|---|
| 3a | G and P, in one window | `migrations_pending_approval/payments_service_role_review_update.sql`, then `migrations/20261110004740_preserve_monthly_renewal.sql` | G preflight `ok`, P preflight `ok` | Register companion rollbacks (`preserve_monthly_renewal_P.rollback.sql`, G rollback). Never apply G alone |
| 3b | D | `migrations_pending_approval/access_codes_one_redemption_per_reference.sql` | D preflight blocking rows `ok`; P postcheck `ok` | `access_codes_one_redemption_per_reference.rollback.sql` |
| 3c | C | `migrations_pending_approval/create_navigator_rate_limit_hits.sql`, with `PERSISTENT_RATE_LIMITS` unset | Register brief checks | `rollback_navigator_rate_limit_hits.sql` |
| 3d | F | `migrations_pending_approval/create_transactional_email_outbox.sql` | F preflight `ok`; no sends | Forward-only repair per the register. The `.down.sql` refuses while the outbox holds rows |
| 3e | Case items | `migrations_pending_approval/create_navigator_case_items.sql` | Owner approval M2; preflight in section 2 | `create_navigator_case_items.down.sql` drops the tables `navigator_case_documents`, `navigator_case_analysis_syncs` and `navigator_case_items` (the tables it creates). It does not touch storage objects. Run it only when those tables hold no customer data, or after a verified B2 dump and owner approval |
| 3f | Case assessments | `migrations_pending_approval/create_navigator_case_assessments.sql` | After 3e | `create_navigator_case_assessments.down.sql` drops `navigator_settlement_exceptions` and `navigator_case_assessments`. Never run it while those tables hold customer data without owner approval |

Rules for every step:
- Apply through the Supabase migration path the owner approves. Record each new migration version in the register.
- After each step, run the register's postcheck. A failed postcheck stops the sequence. Use that item's rollback, then
  report.
- Never edit an applied migration. Repairs go forward in a new file.

Note on 3e and 3f: these two files have not been run against a real PostgreSQL 16 instance in this session. Their
database tests use an in-process PostgreSQL (PGlite) in `api/migration-case-items.test.ts`, and the PostgreSQL CI service
runs the `*.pg.test.ts` suites. Engineering treats the CI result on the frozen SHA as the evidence; if that result is
not green, do not apply 3e or 3f.

## 4. Private bucket

After step 3e (checklist S1 and S2):
- Create `case_documents` as a private bucket. Public = off.
- Policies: none for `anon` or `authenticated`. Access is by the service role from the Cloudflare functions only.
- Rollback: the bucket is removed only after no row in `navigator_case_documents` references its paths, and only with
  the owner's written approval. Never delete objects to roll back a deployment.

## 5. Cloudflare deployment

1. Pages production deployment of the frozen SHA (checklist D3). Deploy after sections 3 and 4 succeed, never before
   (new functions read the new tables).
2. Pages topology and binding: confirm the production branch and binding first (checklist D2). The register notes that
   the Pages project naming must be confirmed before deployment.
3. Workers: the analyzer and queue workers are not redeployed by this release unless the release checklist says so.

## 6. Smoke tests (no paid AI)

Owner account only, synthetic document only:
- Sign in; open the Case Workspace; create or select a test case; upload one synthetic text file; confirm it attaches.
- Sign out and back in; the case and document are still there.
- Confirm a second account cannot open the case (expect a denial).
- Do not generate a Final Case Assessment, run a Forensic Deep Scan, or send an email as part of the smoke test.

## 7. Rollback procedure (in order of severity)

1. Application only (preferred first step): redeploy the recorded Pages deployment ID (D1). The database is not changed.
2. Database: use the register's rollback for the failing item only, after the owner confirms the affected rows. Do not
   run a `.down.sql` on production without (a) a verified B2 dump from the same day and (b) written owner approval.
3. Restore from the B2 dump only as a last resort, into a new database, with owner approval. Do not restore over
   production.
4. Storage: never delete a `case_documents` object to fix an application fault. Hold the object and report it.

## Sign-off record

| Step | Done by | Date | Evidence reference |
|---|---|---|---|
| G0 gates | | | |
| 1 rollback targets | | | |
| 2 preflight | | | |
| 3a to 3f | | | |
| 4 bucket | | | |
| 5 deployment | | | |
| 6 smoke tests | | | |
