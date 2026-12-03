# Owner release checklist (consolidated)

Status as of 2026-12-02, branch `fix/parent-report-20261201`, integration `engineering/integration`, draft PR #222.
Production project: `nxfhvebzzobegubefcda`. Every existing production row and storage object is live, confidential
customer data. Nothing in this checklist deletes or edits a production record.

Engineering has finished its gates (see the release-readiness report). The items below are the only remaining work,
and every one of them is yours. Do not send backups, dumps or storage files to GitHub, public storage, or any
third-party service. Do not put database passwords or service-role keys in chat, in files in the repository, or in
command lines. Use a local `PGPASSFILE` or the approved secret store.

Store all backup material in one folder outside the repository, for example `D:\cyfsa-backups\2026-12-02\`, on a
drive that is encrypted and not synced to cloud storage.

## B. Backups (must all pass before any production change)

| # | Action | Where in the dashboard / how | Expected result | Verification | Done |
|---|---|---|---|---|---|
| B1 | Confirm the project and Supabase's own backups | Supabase dashboard, project `nxfhvebzzobegubefcda`, Project Settings, then Database (backups / point-in-time recovery, if enabled on your plan) | Project ref, region and Postgres major version recorded in your notes | Screenshot kept with the backups (not in the repository) | [ ] |
| B2 | Database dump (custom format, no owner or privileges) | Project Settings, Database: copy the direct connection host (not the pooler). Put the password only in `%APPDATA%\postgresql\pgpass.conf` | File `prod-nxfhvebzzobegubefcda-YYYYMMDD-HHMM.dump` in the backup folder | See command below; then B3 | [ ] |
| B3 | Dump checksums and table of contents | Local PowerShell (below) | `checksums.txt` with SHA-256, `toc.txt` from `pg_restore --list`, no errors | `pg_restore --list` exits 0 and lists `public`, `storage` and `supabase_migrations` entries | [ ] |
| B4 | Schema-only copy for DDL review | Same host, `--schema-only` | File `prod-schema-YYYYMMDD.sql` | Opens and contains `create table` for `navigator_*` tables | [ ] |
| B5 | Storage: the `analysis_jobs` bucket, 108 objects | Supabase dashboard, Storage, bucket `analysis_jobs`. Select all objects and use the dashboard Download action (keep folder paths) | 108 files, 3,645,299 bytes in total | For each file, MD5 must equal the `eTag` shown for that object. Any mismatch or missing file blocks the release | [ ] |
| B6 | Restore rehearsal on a scratch PostgreSQL 16 (not production) | Your local or disposable instance | `pg_restore` finishes with no errors | Row counts match the read-only counts taken on 2026-12-02: payments 3, free_usage 23, analyzer_jobs 17, navigator_paid_sessions 5, storage.objects 108 | [ ] |
| B7 | Write the evidence | `engineering/runbooks/DATABASE_BACKUP_RESTORE_EVIDENCE.md`: dump checksum, B3 result, B5 result, B6 result, date, your initials | Entries filled in, no secrets | Engineering reviews the file, not the dump | [ ] |

Database dump command (run in PowerShell on your trusted machine):

```powershell
$env:PGSSLMODE = "require"
$stamp = Get-Date -Format yyyyMMdd-HHmm
$out = "D:\cyfsa-backups\2026-12-02\prod-nxfhvebzzobegubefcda-$stamp.dump"
pg_dump --format=custom --no-owner --no-privileges --schema=public --schema=storage --schema=supabase_migrations --file $out --host <direct-host> --port 5432 --username <backup-role> --dbname postgres
```

Checksums and table of contents:

```powershell
Get-ChildItem "D:\cyfsa-backups\2026-12-02\*.dump" | Get-FileHash -Algorithm SHA256 | Format-List | Out-File "D:\cyfsa-backups\2026-12-02\checksums.txt" -Encoding utf8
pg_restore --list "D:\cyfsa-backups\2026-12-02\prod-nxfhvebzzobegubefcda-*.dump" | Out-File "D:\cyfsa-backups\2026-12-02\toc.txt" -Encoding utf8
```

Restore rehearsal (scratch database only):

```powershell
pg_restore --no-owner --no-privileges --dbname "postgres://<scratch-user>@localhost:5432/restore_check" "D:\cyfsa-backups\2026-12-02\prod-nxfhvebzzobegubefcda-<stamp>.dump"
```

Secure storage: keep the folder encrypted (for example BitLocker or an encrypted container), limit it to your own
account, and delete any temporary copies from Downloads after you have moved them. Keep the restore evidence with the
backups, but never inside the repository.

## M. Migrations (owner approval required for each; do only after B1 to B7 pass)

The migration sequence is in `engineering/runbooks/PRODUCTION_RELEASE_SEQUENCE.md`. In short:

| # | Item | Your decision | Notes |
|---|---|---|---|
| M1 | Register items G+P (`payments_service_role_review_update.sql` with `preserve_monthly_renewal`), D, C, F | Approve each in writing, or defer | `engineering/MIGRATION_RELEASE_REGISTER.md` marks these PENDING or BLOCKED. Do not apply G without P. Do not apply D before P's postcheck is `ok` |
| M2 | Case workspace: `create_navigator_case_items.sql`, then `create_navigator_case_assessments.sql` | Approve in writing, or defer | These are not in the register. Each has a `.down.sql`. Engineering has not run them against a real PostgreSQL 16 instance in this session (see the release-readiness report) |
| M3 | Read-only preflight of each item on production, through the dashboard SQL editor | Run, and send the output to engineering | Read-only only |

Written approval wording (use your own words): "Approved: apply M2 (case items, then case assessments) to
`nxfhvebzzobegubefcda` after backup B7 is recorded."

## S. Storage and bucket

| # | Action | Where | Expected result | Verification |
|---|---|---|---|---|
| S1 | Create the private bucket `case_documents` (only after M2 is applied) | Supabase dashboard, Storage, New bucket: name `case_documents`, Public bucket OFF | Bucket listed as private | Dashboard shows Public = off |
| S2 | Confirm no policy grants anonymous or authenticated direct access | Storage, Policies for `case_documents` | No policy for `anon` or `authenticated` | Engineering reviews a screenshot or a list of policies (no keys) |

## D. Deployment (after backups, migrations and bucket are done)

| # | Action | Where | Expected result |
|---|---|---|---|
| D1 | Note the current production Cloudflare Pages deployment ID (the rollback target) | Cloudflare dashboard, Workers & Pages, the production Pages project, Deployments | ID recorded in the release notes before any change |
| D2 | Confirm the Pages binding and branch for the production site | Cloudflare dashboard, the project's Settings (owner-open item, see the readiness report) | Production branch and binding match the release checklist |
| D3 | Deploy the frozen release commit (the SHA in the release notes) | Cloudflare Pages, Create deployment, the frozen commit | Deployment succeeds |
| D4 | Smoke test without paid AI | Sign in with an owner test account only; open the Case Workspace; upload one synthetic text file; check it attaches | No model call and no credit used. Do not run paid assessments or deep scans for smoke tests |

## Not owner actions (engineering, tracked in the readiness report)

These are not yours to do, but they must be green before production: the SonarCloud rescan on the latest commit,
the GitHub Actions `CI` and `browser` jobs on the frozen commit (GitHub Actions had a major outage during this session),
and the PostgreSQL CI job.

## Sign-off

- Backups B1 to B7 complete: ______ (date, initials)
- M decisions recorded: ______
- Deployment ID before release: ______
- Frozen commit SHA: ______
