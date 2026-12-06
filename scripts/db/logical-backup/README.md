# Logical backup and restore verification (no Docker, no pg_dump)

These tools back up a Supabase project through the Supabase CLI's read-only queries (`supabase db query --read-only`) and then verify the backup by restoring it into a disposable local PostgreSQL. Output stays **outside the repository** (it contains customer data).

## Usage

- `node backup.mjs <project-ref> <outDir>` writes:
  - the public-schema DDL (`schema.parts.json`: extensions, enums, sequences, functions, tables, constraints, indexes, views, triggers, RLS, ACL grants and revokes);
  - per-table JSON rows;
  - `manifest.json`, with the server-side row count and md5 for each table.
- `node restore-verify.mjs <outDir> <project-ref> <localPgUrl>` restores into the local database and compares every table with production, by count and md5 over rows ordered `COLLATE "C"`.

## Requirements

- A Supabase CLI login (`supabase login`). The read-only role bypasses RLS, so every row is included.

## First use (2026-12-06, `nxfhvebzzobegubefcda`)

- Backed up: 46 tables, 71 rows.
- Restore verification: 46/46 tables matched.
- `supabase_vault` cannot be installed locally. The vault had 0 secrets.
- Storage objects (126 in `analysis_jobs`) are not part of this backup; database migrations do not touch them.
