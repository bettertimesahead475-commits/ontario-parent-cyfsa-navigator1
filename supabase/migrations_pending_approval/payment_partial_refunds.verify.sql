-- READ-ONLY VERIFY for payment_partial_refunds.sql (Migration H). Run right after applying H, and after any repair.
-- Forward order is always E, then H: re-applying E alone replaces H's paid_reserve_credit and paid_refund_one_off_pack
-- with E's (the next pack refund answers no_top_up and leaves the analyses in place). If any row is false after an E
-- re-apply, apply payment_partial_refunds.sql again and re-run this file; every row must be ok.
-- Record no refunds from the start of a repair until every row here is ok: E's pack refund leaves a full refund's
-- analyses in place while marking it complete (runbook step 4 in engineering/reviews/partial-refunds-20261129.md).
begin transaction read only;

with fp as (
  select p.proname, md5(p.prosrc) as fingerprint from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public' and p.proname in ('paid_reserve_credit', 'paid_refund_one_off_pack', 'paid_record_refund'))
select 'paid_record_refund equals Migration H' as check_name,
       coalesce((select string_agg(fingerprint, ',') from fp where proname = 'paid_record_refund'), 'function missing') as detail,
       (select count(*) from fp where proname = 'paid_record_refund') = 1
         and (select fingerprint from fp where proname = 'paid_record_refund') = '5593859d3204531c55ecec4bb6224f9d' as ok
union all
select 'paid_reserve_credit equals Migration H (E''s version here means E was re-applied after H: apply H again)',
       coalesce((select string_agg(fingerprint, ',') from fp where proname = 'paid_reserve_credit'), 'function missing'),
       (select count(*) from fp where proname = 'paid_reserve_credit') = 1
         and (select fingerprint from fp where proname = 'paid_reserve_credit') = 'e2c980bd79bbef26d9088848f7021739'
union all
select 'paid_refund_one_off_pack equals Migration H (E''s version here means E was re-applied after H: apply H again)',
       coalesce((select string_agg(fingerprint, ',') from fp where proname = 'paid_refund_one_off_pack'), 'function missing'),
       (select count(*) from fp where proname = 'paid_refund_one_off_pack') = 1
         and (select fingerprint from fp where proname = 'paid_refund_one_off_pack') = '6b21791ed85d5885d70fd7cb95c68858'
union all
select 'navigator_payment_refunds present',
       (to_regclass('public.navigator_payment_refunds') is not null)::text, to_regclass('public.navigator_payment_refunds') is not null
union all
select 'pack receipts carry H''s order link (navigator_paid_session_refunds.reference_number, access_code_id)',
       (select count(*) from information_schema.columns where table_schema = 'public' and table_name = 'navigator_paid_session_refunds'
          and column_name in ('reference_number', 'access_code_id'))::text,
       (select count(*) from information_schema.columns where table_schema = 'public' and table_name = 'navigator_paid_session_refunds'
          and column_name in ('reference_number', 'access_code_id')) = 2
union all
select 'pack receipts written only by H''s paid_refund_one_off_pack (security definer; service_role cannot insert, update or delete them)',
       coalesce((select p.prosecdef from pg_proc p where p.oid = to_regprocedure('public.paid_refund_one_off_pack(uuid, text, integer)')), false)::text
         || ',' || has_any_column_privilege('service_role', 'public.navigator_paid_session_refunds', 'INSERT, UPDATE')::text
         || ',' || has_table_privilege('service_role', 'public.navigator_paid_session_refunds', 'DELETE, TRUNCATE')::text,
       coalesce((select p.prosecdef from pg_proc p where p.oid = to_regprocedure('public.paid_refund_one_off_pack(uuid, text, integer)')), false)
         and not has_any_column_privilege('service_role', 'public.navigator_paid_session_refunds', 'INSERT, UPDATE')
         and not has_table_privilege('service_role', 'public.navigator_paid_session_refunds', 'DELETE, TRUNCATE')
union all
select 'Migration E old-app guard present and enabled (trigger guard_stacked_paid_session_reduction)',
       exists (select 1 from pg_trigger where tgrelid = to_regclass('public.navigator_paid_sessions') and tgname = 'guard_stacked_paid_session_reduction' and not tgisinternal and tgenabled in ('O', 'A'))::text,
       exists (select 1 from pg_trigger where tgrelid = to_regclass('public.navigator_paid_sessions') and tgname = 'guard_stacked_paid_session_reduction' and not tgisinternal and tgenabled in ('O', 'A'));

rollback;
