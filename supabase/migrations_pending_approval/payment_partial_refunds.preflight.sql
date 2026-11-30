-- READ-ONLY PREFLIGHT for payment_partial_refunds.sql (Migration H). Safe on any project: a read-only transaction that
-- is rolled back. Apply H only if every blocking row has ok = true.
-- Order: E, then H, always; after applying H run payment_partial_refunds.verify.sql. Repair after E was re-applied
-- over H: this preflight passes again (E's functions are back), so apply H again at once, then run the verify.
-- Record no refunds from the start of a repair until the verify is all ok (runbook step 4).
begin transaction read only;

with fp as (
  select p.proname, md5(p.prosrc) as fingerprint from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public' and p.proname in ('paid_reserve_credit', 'paid_refund_one_off_pack', 'paid_record_refund'))
select 'Migration P applied (access_codes.redeemed_session_id present)' as check_name,
       exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'access_codes' and column_name = 'redeemed_session_id')::text as detail,
       exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'access_codes' and column_name = 'redeemed_session_id') as ok, true as blocking
union all
select 'Migration D applied (index access_codes_one_redemption_per_reference present)',
       (to_regclass('public.access_codes_one_redemption_per_reference') is not null)::text,
       to_regclass('public.access_codes_one_redemption_per_reference') is not null, true
union all
select 'Migration E applied (navigator_paid_session_refunds and paid_reserve_credit_tier_default present)',
       (to_regclass('public.navigator_paid_session_refunds') is not null and to_regproc('public.paid_reserve_credit_tier_default') is not null)::text,
       to_regclass('public.navigator_paid_session_refunds') is not null and to_regproc('public.paid_reserve_credit_tier_default') is not null, true
union all
select 'Migration E old-app guard present and enabled (trigger guard_stacked_paid_session_reduction; H passes it like paid_refund_one_off_pack)',
       exists (select 1 from pg_trigger where tgrelid = to_regclass('public.navigator_paid_sessions') and tgname = 'guard_stacked_paid_session_reduction' and not tgisinternal and tgenabled in ('O', 'A'))::text,
       exists (select 1 from pg_trigger where tgrelid = to_regclass('public.navigator_paid_sessions') and tgname = 'guard_stacked_paid_session_reduction' and not tgisinternal and tgenabled in ('O', 'A')), true
union all
select 'paid_reserve_credit equals Migration E (rollback restores that version)',
       coalesce((select string_agg(fingerprint, ',') from fp where proname = 'paid_reserve_credit'), 'function missing'),
       (select count(*) from fp where proname = 'paid_reserve_credit') = 1
         and (select fingerprint from fp where proname = 'paid_reserve_credit') = 'b244a81350e09996c7a9d446c7a37952', true
union all
select 'paid_refund_one_off_pack equals Migration E (rollback restores that version)',
       coalesce((select string_agg(fingerprint, ',') from fp where proname = 'paid_refund_one_off_pack'), 'function missing'),
       (select count(*) from fp where proname = 'paid_refund_one_off_pack') = 1
         and (select fingerprint from fp where proname = 'paid_refund_one_off_pack') = 'e58053f1d32767e96af3c1e6b4814d90', true
union all
select 'paid_record_refund not yet present (false = H applied before: E was re-applied over it, so apply H again now)',
       exists (select 1 from fp where proname = 'paid_record_refund')::text,
       not exists (select 1 from fp where proname = 'paid_record_refund'), false
union all
select 'navigator_payment_refunds not yet present (false = H applied before; the table is kept by the rollback and reused)',
       (to_regclass('public.navigator_payment_refunds') is not null)::text, to_regclass('public.navigator_payment_refunds') is null, false
union all
select 'payment references shared by more than one payment (H refuses those: status ambiguous)',
       (select count(*) from (select upper(btrim(reference_number)) from public.payments where reference_number is not null group by 1 having count(*) > 1) d)::text,
       true, false;

rollback;
