-- READ-ONLY verification of engineering/MIGRATION_RELEASE_REGISTER.md and of every database object the release
-- candidate release/rc-20261128 calls, against nxfhvebzzobegubefcda. Catalog queries only: no customer row is read,
-- nothing is written (read-only transaction, rolled back). Run in the Supabase SQL editor or psql and return the output.
-- One row per check: expected (per the register / RC), observed, match. Any match = false must be resolved before
-- applying a migration or deploying; a migration whose objects are already present must NOT be re-applied blindly.
begin transaction read only;

with
fn(name) as (select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public'),
has_fn as (select name, true as present from fn group by name),
col(t, c) as (select table_name, column_name from information_schema.columns where table_schema = 'public'),
checks(id, check_name, expected, observed) as (
  values
  -- Register entries (status as recorded 2026-11-27)
  ('A', 'free_reserve_scan/free_finalize_scan/free_release_scan present (A applied)', 'true',
     (select (count(distinct name) = 3)::text from fn where name in ('free_reserve_scan','free_finalize_scan','free_release_scan'))),
  ('A', 'free_reconcile uses the audited matcher left(uid, length(lo)) = lo', 'true',
     (select coalesce(bool_or(p.prosrc like '%left(uid, length(lo)) = lo%'), false)::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname='public' and p.proname='free_reconcile')),
  ('B', 'paid_reconcile present (B applied)', 'true', (select exists(select 1 from fn where name = 'paid_reconcile')::text)),
  ('B', 'index analyzer_jobs_live_reservation_idx (B, built separately with CONCURRENTLY)', 'record',
     (select exists(select 1 from pg_indexes where schemaname='public' and indexname='analyzer_jobs_live_reservation_idx')::text)),
  ('P', 'access_codes.redeemed_session_id absent (P not applied)', 'false', (select exists(select 1 from col where t='access_codes' and c='redeemed_session_id')::text)),
  ('P', 'redeem_access_code_atomic md5(prosrc) (ca9f13a8... = pre-P live; b835b252... = P)', 'ca9f13a85933345f0dfede3b1ab2975e',
     (select coalesce(string_agg(md5(p.prosrc), ','), 'missing') from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname='public' and p.proname='redeem_access_code_atomic')),
  ('P', '20261110004740 in supabase_migrations.schema_migrations (drift: expected absent)', 'false',
     (select exists(select 1 from supabase_migrations.schema_migrations where version = '20261110004740')::text)),
  ('G', 'service_role has UPDATE on payments (G not applied)', 'false', (select has_table_privilege('service_role', 'public.payments', 'UPDATE')::text)),
  ('D', 'index access_codes_one_redemption_per_reference absent (D not applied)', 'false',
     (select exists(select 1 from pg_indexes where schemaname='public' and indexname='access_codes_one_redemption_per_reference')::text)),
  ('C', 'table navigator_rate_limit_hits absent (C not applied)', 'false', (select (to_regclass('public.navigator_rate_limit_hits') is not null)::text)),
  ('F', 'table transactional_email_outbox absent (F not applied)', 'false', (select (to_regclass('public.transactional_email_outbox') is not null)::text)),
  ('E', 'navigator_paid_sessions.granted_credits absent (E not applied)', 'false', (select exists(select 1 from col where t='navigator_paid_sessions' and c='granted_credits')::text)),
  ('E', 'paid_refund_one_off_pack / paid_restore_credits absent (E not applied)', 'false',
     (select exists(select 1 from fn where name in ('paid_refund_one_off_pack','paid_restore_credits'))::text)),
  ('ledger', 'payment_accounting_ledger absent (#212, not in RC)', 'false', (select (to_regclass('public.payment_accounting_ledger') is not null)::text)),
  ('refnum', 'payments_reference_number_key unique index (payments_reference_number_unique.sql)', 'record',
     (select exists(select 1 from pg_indexes where schemaname='public' and indexname='payments_reference_number_key')::text)),
  -- Performance migrations used by the RC but NOT in the register (both features are off unless their flag is set)
  ('perf', 'analyzer_job_ledger + read/write functions (create_navigator_analysis_ledger.sql; ANALYZER_JOB_LEDGER=on)', 'record',
     (select ((to_regclass('public.analyzer_job_ledger') is not null) and exists(select 1 from fn where name='analyzer_job_ledger_write'))::text)),
  ('perf', 'navigator_report_cache (create_navigator_report_cache.sql; reuse/foundation features)', 'record',
     (select (to_regclass('public.navigator_report_cache') is not null)::text)),
  -- Objects the RC calls at runtime with no flag: all must be present
  ('rc', 'analyzer queue functions (claim/update/get/create/fail_dead_letter/complete_recovered/requeue_from_dlq)', 'true',
     (select (count(distinct name) = 7)::text from fn where name in ('analyzer_claim_job','analyzer_update_job','analyzer_get_job','analyzer_create_job','analyzer_fail_dead_letter','analyzer_complete_recovered_job','analyzer_requeue_from_dlq'))),
  ('rc', 'missing analyzer queue functions', '', (select coalesce(string_agg(x, ','), '') from unnest(array['analyzer_claim_job','analyzer_update_job','analyzer_get_job','analyzer_create_job','analyzer_fail_dead_letter','analyzer_complete_recovered_job','analyzer_requeue_from_dlq']) x where not exists(select 1 from fn where name = x))),
  ('rc', 'paid credit functions (paid_reserve_credit/paid_finalize_credit/paid_release_credit)', 'true',
     (select (count(distinct name) = 3)::text from fn where name in ('paid_reserve_credit','paid_finalize_credit','paid_release_credit'))),
  ('rc', 'tables analyzer_jobs, free_usage, payments, access_codes, navigator_paid_sessions present', 'true',
     (select (to_regclass('public.analyzer_jobs') is not null and to_regclass('public.free_usage') is not null and to_regclass('public.payments') is not null
              and to_regclass('public.access_codes') is not null and to_regclass('public.navigator_paid_sessions') is not null)::text)),
  ('rc', 'analyzer_jobs.attempt_count present (free-trial run budget counts claims)', 'true', (select exists(select 1 from col where t='analyzer_jobs' and c='attempt_count')::text)),
  ('rc', 'payments.payment_email present (checkout email recovery reads it)', 'true', (select exists(select 1 from col where t='payments' and c='payment_email')::text)),
  ('rc', 'navigator_payment_summary / navigator_parent_matter_setup present', 'true',
     (select (exists(select 1 from fn where name='navigator_parent_matter_setup') and (exists(select 1 from fn where name='navigator_payment_summary') or to_regclass('public.navigator_payment_summary') is not null))::text)),
  ('history', 'latest applied migration version', 'record', (select coalesce(max(version), 'none') from supabase_migrations.schema_migrations)),
  ('history', 'applied versions since 20261101', 'record', (select coalesce(string_agg(version, ',' order by version), 'none') from supabase_migrations.schema_migrations where version >= '20261101'))
)
select id, check_name, expected, observed,
       case when expected = 'record' then null else expected = observed end as match
from checks;

rollback;
