-- READ-ONLY preflight for create_navigator_analysis_ledger.sql. Every row must be ok before applying.
select 'ledger_table_absent' as check_name, coalesce(to_regclass('public.analyzer_job_ledger')::text, 'absent') as detail,
       to_regclass('public.analyzer_job_ledger') is null as ok, true as blocking
union all
select 'ledger_functions_absent', coalesce(string_agg(p.proname, ','), 'none'), count(*) = 0, true
  from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in ('analyzer_job_ledger_read', 'analyzer_job_ledger_write')
union all
select 'analyzer_jobs_pk_text_job_id', coalesce(max(a.atttypid::regtype::text), 'missing'), coalesce(bool_and(a.atttypid = 'text'::regtype), false), true
  from pg_constraint c join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any (c.conkey)
 where c.conrelid = to_regclass('public.analyzer_jobs') and c.contype = 'p'
union all
select 'analyzer_jobs_lease_columns', string_agg(column_name || ':' || data_type, ','), count(*) = 3, true
  from information_schema.columns where table_schema = 'public' and table_name = 'analyzer_jobs'
   and ((column_name = 'worker_token' and data_type = 'uuid') or (column_name = 'lease_expires_at' and data_type = 'timestamp with time zone') or (column_name = 'status' and data_type = 'text'))
union all
select 'roles_present', string_agg(rolname, ','), count(*) = 3, true from pg_roles where rolname in ('anon', 'authenticated', 'service_role')
union all
select 'migration_head', coalesce(max(version), 'none'), true, false from supabase_migrations.schema_migrations;
