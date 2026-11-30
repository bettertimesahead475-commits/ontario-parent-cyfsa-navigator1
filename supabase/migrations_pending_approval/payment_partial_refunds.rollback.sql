-- ROLLBACK for payment_partial_refunds.sql (Migration H). PENDING APPROVAL: run only with written owner approval.
-- Drops paid_record_refund and restores Migration E's paid_reserve_credit wrapper and paid_refund_one_off_pack exactly.
-- Gives service_role back E's insert on navigator_paid_session_refunds (H revokes it).
-- Keeps the order-link columns H added to navigator_paid_session_refunds (E's functions ignore them; receipts written
-- after the rollback are linked again, or refuse partial refunds, when H is re-applied).
-- Keeps public.navigator_payment_refunds: it is the financial record of amounts already returned (revenue keeps
-- reading it). After rollback the console refuses partial refunds (501), and a later full refund of a partly refunded
-- order is recorded and emailed at the full price again, so the admin must correct that amount by hand.
-- Refuses while an unexpired session had analyses removed by a partial refund: E's wrapper never lowers an allowance
-- below the tier default, so those customers would silently get the removed analyses back. To accept that knowingly,
-- run it with `set navigator.allow_partial_refund_restore = 'on';` in the same session, after the owner has decided.
begin;

do $$
declare
  v_affected integer;
begin
  if to_regclass('public.navigator_payment_refunds') is null then return; end if;
  select count(distinct r.session_id) into v_affected
    from public.navigator_payment_refunds r join public.navigator_paid_sessions s on s.id = r.session_id
    where r.analyses_removed > 0 and s.expires_at > now();
  if v_affected > 0 and coalesce(current_setting('navigator.allow_partial_refund_restore', true), '') <> 'on' then
    raise exception 'Migration H rollback refused: % unexpired session(s) had analyses removed by a partial refund and would get them back. Set navigator.allow_partial_refund_restore = on to accept.', v_affected
      using errcode = '55000';
  end if;
end $$;

drop function if exists public.paid_record_refund(text, integer, text, text, text, boolean, boolean);

create or replace function public.paid_reserve_credit(
  p_session text, p_request text, p_scope text, p_granted integer, p_now timestamptz, p_ttl interval, p_claim_window interval)
returns jsonb
language plpgsql
as $$
declare
  v_granted integer := p_granted;
begin
  if p_scope = 'total' then
    -- The session lock first (re-entrant, the original takes it again), then the allowance: a refund or a top-up that
    -- holds the lock is committed before it is read, so a refunded pack's analyses can never be reserved.
    perform pg_advisory_xact_lock(hashtextextended(p_session, 0));
    select greatest(p_granted, coalesce(s.granted_credits, p_granted)) into v_granted
      from public.navigator_paid_sessions s where s.id::text = p_session;
    v_granted := coalesce(v_granted, p_granted);
  end if;
  return public.paid_reserve_credit_tier_default(p_session, p_request, p_scope, v_granted, p_now, p_ttl, p_claim_window);
end
$$;

revoke all on function public.paid_reserve_credit(text, text, text, integer, timestamptz, interval, interval) from public, anon, authenticated;
grant execute on function public.paid_reserve_credit(text, text, text, integer, timestamptz, interval, interval) to service_role;

create or replace function public.paid_refund_one_off_pack(p_session uuid, p_refund_key text, p_days integer)
returns jsonb
language plpgsql
set navigator.e_pack_refund = 'off'
as $$
declare
  v_s public.navigator_paid_sessions%rowtype;
  v_prior public.navigator_paid_session_refunds%rowtype;
  v_pack integer;
  v_before integer;
  v_after integer;
  v_used integer;
  v_reserved integer;
  v_reported integer;
  v_over integer;
  v_prefix text := 'paid_res_' || p_session::text || '_';
begin
  if p_session is null or coalesce(p_refund_key, '') = '' or p_days is null or p_days < 0 then
    raise exception 'paid_refund_one_off_pack: session, refund key and days are required' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_session::text, 0));
  select * into v_prior from public.navigator_paid_session_refunds where refund_key = p_refund_key;
  if found then
    return jsonb_build_object('status', 'already_applied', 'session_id', v_prior.session_id,
      'granted_before', v_prior.granted_before, 'granted_after', v_prior.granted_after,
      'used', v_prior.used_at_refund, 'reserved', v_prior.reserved_at_refund,
      'used_beyond_remaining', v_prior.used_beyond_remaining);
  end if;
  select * into v_s from public.navigator_paid_sessions where id = p_session for update;
  if not found then return jsonb_build_object('status', 'not_found'); end if;
  v_pack := case v_s.tier when 'Basic' then 3 when 'AnalyzerBasic' then 3 when 'Premium' then 5 when 'AnalyzerPremium' then 5 end;
  if v_pack is null then return jsonb_build_object('status', 'not_one_off', 'tier', v_s.tier); end if;
  v_before := coalesce(v_s.granted_credits, v_pack);
  if v_before >= 2 * v_pack then
    v_after := v_before - v_pack;
  elsif exists (select 1 from public.navigator_paid_session_refunds where session_id = p_session) then
    -- The last pack of a session whose other packs were refunded: its 30 days go, nothing is left to grant.
    v_after := 0;
  else
    return jsonb_build_object('status', 'no_top_up', 'granted', v_before);
  end if;
  select coalesce(max(analyses_used), 0) into v_used from public.free_usage where uid = 'paid_session_' || p_session::text || '_total';
  select count(*) into v_reserved from public.free_usage
    where left(uid, length(v_prefix)) = v_prefix and email = 'reservation:reserved' and analyses_used > 0;
  -- Overage already reported by earlier refunds of this session is not reported again (a replacement pack bought
  -- after a refund raises the allowance without new usage).
  select coalesce(sum(used_beyond_remaining), 0) into v_reported from public.navigator_paid_session_refunds where session_id = p_session;
  v_over := greatest(greatest(v_used - v_after, 0) - greatest(greatest(v_used - v_before, 0), v_reported), 0);
  perform set_config('navigator.e_pack_refund', 'on', true);
  update public.navigator_paid_sessions
    set granted_credits = case when v_after > v_pack then v_after else null end,
        expires_at = expires_at - make_interval(days => p_days)
    where id = p_session;
  insert into public.navigator_paid_session_refunds (refund_key, session_id, granted_before, granted_after, used_at_refund, reserved_at_refund, used_beyond_remaining)
    values (p_refund_key, p_session, v_before, v_after, v_used, v_reserved, v_over);
  return jsonb_build_object('status', 'applied', 'session_id', p_session, 'granted_before', v_before, 'granted_after', v_after,
    'used', v_used, 'reserved', v_reserved, 'used_beyond_remaining', v_over,
    'expires_at', v_s.expires_at - make_interval(days => p_days));
end
$$;
revoke all on function public.paid_refund_one_off_pack(uuid, text, integer) from public, anon, authenticated;
grant execute on function public.paid_refund_one_off_pack(uuid, text, integer) to service_role;
-- E's own grant: E's pack refund runs as its caller and writes receipts itself.
grant select, insert on table public.navigator_paid_session_refunds to service_role;
commit;
