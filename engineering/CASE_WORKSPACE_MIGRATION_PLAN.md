# Case workspace: consolidated production change plan (NOT APPLIED)

Status: prepared and tested offline only. Nothing here has been run against the staging-named
Supabase project, which is the production database. Each item needs explicit approval.

## 1. Tables (supabase/migrations_pending_approval/create_navigator_case_items.sql)
- `navigator_case_items`: analysed points with verbatim quote, page/paragraph, verification status,
  unique key (matter_id, fingerprint, content_hash), conflict link, parent note column.
- `navigator_case_analysis_syncs`: one row per (matter, analysis) so a repeated sync is a no-op.
- `navigator_case_documents`: original document metadata; partial unique indexes so a deleted
  document does not block a re-upload.
- Purpose: store analyzer output inside a case without any new model call.
- Risks: additive only. No existing table is altered. Foreign keys reference navigator_matters and accounts.
- Backup: take a full logical backup of the staging-named project before applying.
- Rollback: create_navigator_case_items.down.sql drops only these three tables.
- Test status: the SQL is NOT run in any database here. Before approval, apply to a disposable
  PostgreSQL instance and run the tests in api/cloudflare-case-items.test.ts against it.

## 2. Storage bucket
- Create a PRIVATE bucket named `case_documents`. Public access must stay off.
- Storage policies: service role only. No anonymous or authenticated direct access.
- Risks: stored bytes are personal records. Retention is the parent's choice; deletion removes bytes first.
- Rollback: empty and remove the bucket after confirming no rows reference it.

## 3. Native Cloudflare routes (deployment, separate from the database)
- Routes in functions/api/_parent-cases.ts, _case-items.ts, _case-documents.ts and the workspace/ folder.
- Deployment changes the production site. Approve separately, after the migration is applied.

## 4. Not included
- Archive of cases: needs a column (for example `archived_at` on navigator_matters) or a table.
  Deferred until the core workspace is confirmed working, as instructed.
- Final Case Assessment across documents: requires a paid model run and page-level capture of
  extracted text. Not built; needs explicit customer authorization before any run.
