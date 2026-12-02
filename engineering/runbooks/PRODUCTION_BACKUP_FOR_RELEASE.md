# Production backup for the Navigator release

Scope: the owner-confirmed production Supabase project `nxfhvebzzobegubefcda`. This procedure is required before
any migration, bucket change or deployment. It complements [DATABASE_BACKUP_RESTORE.md](DATABASE_BACKUP_RESTORE.md).

## Hard rules
- Read-only. Nothing here writes to, deletes from or migrates the production database.
- Engineering does not extract or request database or service-role credentials. The owner runs the dump on a trusted machine
  with credentials from the Supabase dashboard or the approved secret store.
- Backups are confidential customer data. Keep them outside the repository and out of GitHub, public storage and
  third-party services. Never commit them.
- A row count or digest is evidence of what was backed up. It is not a backup. The dump file and the storage files are the backup.

## Part A: database dump (owner)
1. Confirm the project in the Supabase dashboard: project ref, region, Postgres major version.
2. Take the dashboard's direct connection string for the project (not the pooler). Put the password only in a local
   `PGPASSFILE` (mode 0600 equivalent on Windows), never in the command line.
3. Dump the public and storage schemas with data, in custom format, so the restore can be verified:

```powershell
$env:PGSSLMODE = "require"
pg_dump --format=custom --no-owner --no-privileges --schema=public --schema=storage --schema=supabase_migrations `
  --file "D:\cyfsa-backups\prod-nxfhvebzzobegubefcda-$(Get-Date -Format yyyyMMdd-HHmm).dump" `
  --host <direct-host> --port 5432 --username <backup-role> --dbname postgres
```

4. Record a checksum manifest for the dump (SHA-256) and the `pg_restore --list` table of contents:

```powershell
Get-FileHash "D:\cyfsa-backups\prod-nxfhvebzzobegubefcda-*.dump" -Algorithm SHA256 | Format-List
pg_restore --list "D:\cyfsa-backups\prod-nxfhvebzzobegubefcda-*.dump" > "D:\cyfsa-backups\toc.txt"
```

5. Also keep the schema-only dump for DDL review, and a per-table row count that matches the read-only counts taken
   on 2026-12-02 (payments 3, free_usage 23, analyzer_jobs 17, navigator_paid_sessions 5, storage.objects 108).

## Part B: storage objects (owner)
- Download all 108 objects in bucket `analysis_jobs` from the dashboard, keeping original paths.
- Verify: file count 108, total size 3,645,299 bytes, and each file's MD5 against the `eTag` in the inventory
  (`storage.objects` where `bucket_id = 'analysis_jobs'`). Any mismatch or missing object blocks the release.

## Part C: restore rehearsal (not production)
1. Restore into a scratch PostgreSQL 16 instance (local or the owner's disposable instance). Do not restore over production.
```powershell
pg_restore --no-owner --no-privileges --dbname "postgres://scratch-user@localhost:5432/restore_check" "D:\cyfsa-backups\prod-nxfhvebzzobegubefcda-*.dump"
```
2. Recompute the same row counts and digests in the scratch database and compare them with production:
   `md5(string_agg(x::text, '|' order by x::text))` per table, as in the 2026-12-02 manifest.
3. Record pass or fail, with the checksum of the dump file, in `engineering/runbooks/DATABASE_BACKUP_RESTORE_EVIDENCE.md`.

## Status (2026-12-02)
- Read-only counts and content digests: taken (see the scratchpad manifest).
- Dump file and checksum: **not yet taken. Owner action.**
- Storage download and MD5 verification: **pending the owner's download.**
- Restore rehearsal: **not yet run.** Blocked on the dump.
- Release gate: none of the migrations or the deployment may run until Parts A to C pass.
