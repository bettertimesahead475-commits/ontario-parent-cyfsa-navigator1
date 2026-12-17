-- Migration H: partial refunds. PENDING APPROVAL: apply only with written owner approval, after P, G, D, the paid
-- credit reservation functions and E, and only when payment_partial_refunds.preflight.sql passes.
-- Owner decision: PR #184 comment 7228793215. Policy (engineering/reviews/partial-refunds-20261129.md):
--   * The amount actually returned is stored in integer cents, once per refund key (a retry returns the first result).
--     Cumulative refunds of one payment never exceed the amount paid. A full refund is an explicit, separate choice.
--   * One-off packs: after a partial refund the payment keeps floor(pack x unrefunded share) of its analyses rounded in
--     the customer's favour, i.e. floor(pack x refunded cents / paid cents) analyses are removed in total, and only
--     from analyses that are still unused. Used and reserved analyses are never taken back; the shortfall is reported
--     as analyses_unremovable. Days are not shortened.
--   * Monthly plans: floor(30 x refunded cents / paid cents) days are removed in total, never before now. Analyses are
--     unchanged.
--   * The order must be activated (a redeemed code) for a partial refund; otherwise only a full refund is possible.
-- Locks: the payment reference (same key as redeem_access_code_atomic, so an activation and a refund of one order are
-- serialised), then the session (same key as paid_reserve_credit and paid_refund_one_off_pack).
-- Order: E, then H, always. Re-applying E (for example to repair it) replaces H's paid_reserve_credit and
-- paid_refund_one_off_pack with E's (a later pack refund then answers no_top_up); apply H again straight after and run
-- payment_partial_refunds.verify.sql, which must show every row ok.
begin;

create table if not exists public.navigator_payment_refunds (
  refund_key text primary key,
  reference_number text not null,
  amount_cents integer not null check (amount_cents > 0),
  is_full boolean not null,
  actor text not null check (length(btrim(actor)) > 0),
  reason text not null check (length(btrim(reason)) > 0),
  paid_cents integer not null check (paid_cents > 0),
  cumulative_cents integer not null,
  session_id uuid references public.navigator_paid_sessions(id) on delete set null,
  pack integer,
  analyses_removed integer not null default 0 check (analyses_removed >= 0),
  analyses_unremovable integer not null default 0 check (analyses_unremovable >= 0),
  days_removed integer not null default 0 check (days_removed >= 0),
  warnings text[] not null default '{}',
  recorded_at timestamptz not null default now(),
  constraint navigator_payment_refunds_within_paid check (cumulative_cents >= amount_cents and cumulative_cents <= paid_cents)
);
create index if not exists navigator_payment_refunds_reference_idx on public.navigator_payment_refunds (reference_number);
create unique index if not exists navigator_payment_refunds_one_full_per_reference
  on public.navigator_payment_refunds (reference_number) where is_full;
alter table public.navigator_payment_refunds enable row level security;
revoke all on table public.navigator_payment_refunds from public, anon, authenticated;
grant select, insert on table public.navigator_payment_refunds to service_role;

-- Which order and access code each pack refund (E's receipt) took back, written by H's paid_refund_one_off_pack only
-- after it checked the code is used, belongs to the session and the key is exactly '<stored reference>:<code id>'.
-- The partial-after-pack refusal reads this link, never the key text. Receipts written before H are linked here by that
-- same exact match; any left unlinked block partial refunds on their session (fail closed).
alter table public.navigator_paid_session_refunds add column if not exists reference_number text;
alter table public.navigator_paid_session_refunds add column if not exists access_code_id uuid;
create index if not exists navigator_paid_session_refunds_reference_idx on public.navigator_paid_session_refunds (reference_number);
update public.navigator_paid_session_refunds r
  set reference_number = upper(btrim(c.reference_number)), access_code_id = c.id
  from public.access_codes c
  where r.access_code_id is null and c.used_at is not null
    and r.refund_key = c.reference_number || ':' || c.id::text
    and (c.redeemed_session_id = r.session_id
         or exists (select 1 from public.navigator_paid_sessions s where s.id = r.session_id and s.access_code_id = c.id));
-- Only paid_refund_one_off_pack (security definer, below) writes receipts: a receipt inserted or edited directly by a
-- service caller could carry a link to an order that was never refunded and block its partial refunds. No application
-- code writes this table (only E's and H's function do). The rollback gives service_role back E's insert grant.
revoke insert, update, delete, truncate on table public.navigator_paid_session_refunds from service_role;

create or replace function public.paid_record_refund(
  p_reference text, p_amount_cents integer, p_refund_key text, p_actor text, p_reason text,
  p_full boolean default false, p_dry_run boolean default false)
returns jsonb
language plpgsql
set navigator.e_pack_refund = 'off'
as $$
declare
  v_ref text := nullif(upper(btrim(coalesce(p_reference, ''))), '');
  v_prior public.navigator_payment_refunds%rowtype;
  v_count integer;
  v_status text;
  v_amount_paid numeric;
  v_plan text;
  v_paid integer;
  v_refunded integer;
  v_remaining integer;
  v_amount integer;
  v_cum integer;
  v_session_id uuid;
  v_s public.navigator_paid_sessions%rowtype;
  v_pack integer;
  v_allow integer;
  v_used integer := 0;
  v_reserved integer := 0;
  v_unused integer := 0;
  v_unused_pack integer := 0;
  v_removed_before integer := 0;
  v_days_before integer := 0;
  v_inc integer := 0;
  v_removed integer := 0;
  v_unremovable integer := 0;
  v_days integer := 0;
  v_warn text[] := '{}';
  v_prefix text;
begin
  if v_ref is null then raise exception 'paid_record_refund: reference is required' using errcode = '22023'; end if;
  if not coalesce(p_full, false) and (p_amount_cents is null or p_amount_cents <= 0) then
    raise exception 'paid_record_refund: a positive amount in cents is required' using errcode = '22023';
  end if;
  if not coalesce(p_dry_run, false) and (coalesce(btrim(p_refund_key), '') = '' or coalesce(btrim(p_actor), '') = ''
      or coalesce(btrim(p_reason), '') = '') then
    raise exception 'paid_record_refund: refund key, actor and reason are required' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('navigator-reference:' || v_ref, 0));

  if not coalesce(p_dry_run, false) then
    select * into v_prior from public.navigator_payment_refunds where refund_key = p_refund_key;
    if found then
      if v_prior.reference_number <> v_ref then
        raise exception 'paid_record_refund: refund key belongs to another payment' using errcode = '22023';
      end if;
      return to_jsonb(v_prior) || jsonb_build_object('status', 'already_applied',
        'remaining_cents', v_prior.paid_cents - (select coalesce(sum(amount_cents), 0) from public.navigator_payment_refunds where reference_number = v_ref),
        'days_removed_before', (select coalesce(sum(days_removed), 0) from public.navigator_payment_refunds where reference_number = v_ref and not is_full));
    end if;
  end if;

  select count(*) into v_count from public.payments where upper(btrim(reference_number)) = v_ref;
  if v_count = 0 then return jsonb_build_object('status', 'not_found'); end if;
  if v_count > 1 then return jsonb_build_object('status', 'ambiguous'); end if;
  select status, amount, plan into v_status, v_amount_paid, v_plan from public.payments where upper(btrim(reference_number)) = v_ref;
  if v_status is distinct from 'approved' then return jsonb_build_object('status', 'not_paid', 'payment_status', v_status); end if;
  v_paid := round(v_amount_paid * 100)::integer;
  if v_paid <= 0 then return jsonb_build_object('status', 'not_paid', 'payment_status', v_status); end if;
  select coalesce(sum(amount_cents), 0), coalesce(sum(analyses_removed), 0), coalesce(sum(days_removed), 0)
    into v_refunded, v_removed_before, v_days_before
    from public.navigator_payment_refunds where reference_number = v_ref;
  v_remaining := v_paid - v_refunded;
  if v_remaining <= 0 then
    return jsonb_build_object('status', 'fully_refunded', 'paid_cents', v_paid, 'refunded_cents', v_refunded, 'remaining_cents', 0);
  end if;
  if coalesce(p_full, false) then
    v_amount := v_remaining;
  elsif p_amount_cents > v_remaining then
    return jsonb_build_object('status', 'exceeds_refundable', 'paid_cents', v_paid, 'refunded_cents', v_refunded, 'remaining_cents', v_remaining);
  elsif p_amount_cents = v_remaining then
    return jsonb_build_object('status', 'use_full_refund', 'paid_cents', v_paid, 'refunded_cents', v_refunded, 'remaining_cents', v_remaining);
  else
    v_amount := p_amount_cents;
  end if;
  v_cum := v_refunded + v_amount;

  select coalesce(c.redeemed_session_id, s.id) into v_session_id
    from public.access_codes c left join public.navigator_paid_sessions s on s.access_code_id = c.id
    where upper(btrim(c.reference_number)) = v_ref and c.used_at is not null
    order by c.used_at desc limit 1;
  if v_session_id is null and not coalesce(p_full, false) then
    return jsonb_build_object('status', 'not_activated', 'paid_cents', v_paid, 'refunded_cents', v_refunded, 'remaining_cents', v_remaining);
  end if;

  if v_session_id is not null then
    perform pg_advisory_xact_lock(hashtextextended(v_session_id::text, 0));
    -- A pack refund (paid_refund_one_off_pack) already took this order's pack and 30 days back; a partial refund on top
    -- would take them a second time. Read from the receipt's checked link, under the same session lock. A receipt on
    -- this session with no link (written before H, or by E's function after an E re-apply) refuses too.
    if not coalesce(p_full, false) and exists (select 1 from public.navigator_paid_session_refunds r
        where r.access_code_id is null and r.session_id = v_session_id) then
      return jsonb_build_object('status', 'pack_refund_unlinked', 'paid_cents', v_paid, 'refunded_cents', v_refunded, 'remaining_cents', v_remaining);
    end if;
    if not coalesce(p_full, false) and exists (select 1 from public.navigator_paid_session_refunds r where r.reference_number = v_ref) then
      return jsonb_build_object('status', 'pack_refunded', 'paid_cents', v_paid, 'refunded_cents', v_refunded, 'remaining_cents', v_remaining);
    end if;
    select * into v_s from public.navigator_paid_sessions where id = v_session_id for update;
    if found then
      v_pack := case v_s.tier when 'Basic' then 3 when 'AnalyzerBasic' then 3 when 'Premium' then 5 when 'AnalyzerPremium' then 5 end;
      if v_pack is not null then
        v_prefix := 'paid_res_' || v_s.id::text || '_';
        v_allow := coalesce(v_s.granted_credits, v_pack);
        select coalesce(max(analyses_used), 0) into v_used from public.free_usage where uid = 'paid_session_' || v_s.id::text || '_total';
        select count(*) into v_reserved from public.free_usage
          where left(uid, length(v_prefix)) = v_prefix and email = 'reservation:reserved' and analyses_used > 0;
        -- The session counter counts reserved (in-progress) analyses too: consumed = counter - reserved.
        v_unused := greatest(v_allow - v_used, 0);
        v_used := greatest(v_used - v_reserved, 0);
        v_unused_pack := least(v_unused, greatest(v_pack - v_removed_before, 0));
        if not coalesce(p_full, false) then
          v_inc := greatest(((v_pack::bigint * v_cum) / v_paid)::integer - v_removed_before, 0);
          v_removed := least(v_inc, v_unused);
          v_unremovable := v_inc - v_removed;
        end if;
        if v_unused_pack = 0 then v_warn := array_append(v_warn, 'pack_fully_consumed'); end if;
        if v_unremovable > 0 then v_warn := array_append(v_warn, 'balance_would_go_negative'); end if;
        if v_amount::bigint * v_pack > v_paid::bigint * v_unused_pack then v_warn := array_append(v_warn, 'refund_exceeds_unused_value'); end if;
      elsif not coalesce(p_full, false) then
        v_days := greatest(((30::bigint * v_cum) / v_paid)::integer - v_days_before, 0);
        -- Never record more days than the access still has (whole days; the customer keeps any part day).
        if v_days > greatest(floor(extract(epoch from (v_s.expires_at - now())) / 86400)::integer, 0) then
          v_days := greatest(floor(extract(epoch from (v_s.expires_at - now())) / 86400)::integer, 0);
          v_warn := array_append(v_warn, 'days_exceed_remaining_access');
        end if;
      end if;
      if v_s.revoked_at is not null or v_s.expires_at <= now() then v_warn := array_append(v_warn, 'access_already_ended'); end if;
    end if;
  end if;

  if not coalesce(p_dry_run, false) then
    -- E's guard admits this reduction: its receipt is written below in the same transaction.
    perform set_config('navigator.e_pack_refund', 'on', true);
    if v_removed > 0 then
      update public.navigator_paid_sessions set granted_credits = v_allow - v_removed where id = v_s.id;
    end if;
    if v_days > 0 then
      update public.navigator_paid_sessions set expires_at = expires_at - make_interval(days => v_days) where id = v_s.id;
    end if;
    insert into public.navigator_payment_refunds (refund_key, reference_number, amount_cents, is_full, actor, reason, paid_cents,
        cumulative_cents, session_id, pack, analyses_removed, analyses_unremovable, days_removed, warnings)
      values (p_refund_key, v_ref, v_amount, coalesce(p_full, false), btrim(p_actor), btrim(p_reason), v_paid, v_cum,
        v_s.id, v_pack, v_removed, v_unremovable, v_days, v_warn);
  end if;

  return jsonb_build_object('status', case when coalesce(p_dry_run, false) then 'preview' else 'applied' end,
    'reference_number', v_ref, 'plan', v_plan, 'is_full', coalesce(p_full, false), 'amount_cents', v_amount,
    'paid_cents', v_paid, 'refunded_before_cents', v_refunded, 'cumulative_cents', v_cum, 'remaining_cents', v_paid - v_cum,
    'session_id', v_s.id, 'tier', v_s.tier, 'pack', v_pack, 'purchased', v_allow, 'used', v_used, 'reserved', v_reserved,
    'unused', v_unused, 'analyses_removed', v_removed, 'analyses_removed_before', v_removed_before,
    'analyses_unremovable', v_unremovable, 'days_removed', v_days, 'days_removed_before', v_days_before, 'warnings', to_jsonb(v_warn));
end
$$;
revoke all on function public.paid_record_refund(text, integer, text, text, text, boolean, boolean) from public, anon, authenticated;
grant execute on function public.paid_record_refund(text, integer, text, text, text, boolean, boolean) to service_role;

-- E's wrapper never lowered an allowance below the tier default; a partial refund must be able to. On every state E
-- can produce (granted_credits null or above the tier default) this is the same allowance.
create or replace function public.paid_reserve_credit(
  p_session text, p_request text, p_scope text, p_granted integer, p_now timestamptz, p_ttl interval, p_claim_window interval)
returns jsonb
language plpgsql
as $$
declare
  v_granted integer := p_granted;
begin
  if p_scope = 'total' then
    perform pg_advisory_xact_lock(hashtextextended(p_session, 0));
    select coalesce(s.granted_credits, p_granted) into v_granted
      from public.navigator_paid_sessions s where s.id::text = p_session;
    v_granted := coalesce(v_granted, p_granted);
  end if;
  return public.paid_reserve_credit_tier_default(p_session, p_request, p_scope, v_granted, p_now, p_ttl, p_claim_window);
end
$$;
revoke all on function public.paid_reserve_credit(text, text, text, integer, timestamptz, interval, interval) from public, anon, authenticated;
grant execute on function public.paid_reserve_credit(text, text, text, integer, timestamptz, interval, interval) to service_role;

-- E's pack refund, aware of partial refunds: analyses a partial refund of this payment already removed are not removed
-- again, and analyses partially removed from the session's other payments do not hide a top-up. The refund key is
-- '<reference>:<code id>' (functions/api/admin/[[path]].ts).
create or replace function public.paid_refund_one_off_pack(p_session uuid, p_refund_key text, p_days integer)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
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
  v_part_session integer;
  v_part_ref integer;
  v_code_id uuid;
  v_code_ref text;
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
  -- The receipt names one used access code of this session, exactly as '<stored reference>:<code id>'; anything else
  -- writes nothing. The order is taken from that code, not from the key text.
  select c.id, upper(btrim(c.reference_number)) into v_code_id, v_code_ref from public.access_codes c
    where (c.redeemed_session_id = p_session or c.id = v_s.access_code_id) and c.used_at is not null
      and c.reference_number || ':' || c.id::text = p_refund_key
    limit 1;
  if v_code_id is null then return jsonb_build_object('status', 'not_linked'); end if;
  v_pack := case v_s.tier when 'Basic' then 3 when 'AnalyzerBasic' then 3 when 'Premium' then 5 when 'AnalyzerPremium' then 5 end;
  if v_pack is null then return jsonb_build_object('status', 'not_one_off', 'tier', v_s.tier); end if;
  select coalesce(sum(analyses_removed), 0) into v_part_session from public.navigator_payment_refunds where session_id = p_session;
  select coalesce(sum(analyses_removed), 0) into v_part_ref from public.navigator_payment_refunds
    where session_id = p_session and reference_number = v_code_ref;
  v_before := coalesce(v_s.granted_credits, v_pack);
  if v_before + v_part_session >= 2 * v_pack then
    v_after := greatest(v_before - greatest(v_pack - v_part_ref, 0), 0);
  elsif exists (select 1 from public.navigator_paid_session_refunds where session_id = p_session) then
    v_after := 0;
  else
    return jsonb_build_object('status', 'no_top_up', 'granted', v_before);
  end if;
  select coalesce(max(analyses_used), 0) into v_used from public.free_usage where uid = 'paid_session_' || p_session::text || '_total';
  select count(*) into v_reserved from public.free_usage
    where left(uid, length(v_prefix)) = v_prefix and email = 'reservation:reserved' and analyses_used > 0;
  select coalesce(sum(used_beyond_remaining), 0) into v_reported from public.navigator_paid_session_refunds where session_id = p_session;
  v_over := greatest(greatest(v_used - v_after, 0) - greatest(greatest(v_used - v_before, 0), v_reported), 0);
  perform set_config('navigator.e_pack_refund', 'on', true);
  update public.navigator_paid_sessions
    set granted_credits = case when v_after > 0 then v_after else null end,
        expires_at = expires_at - make_interval(days => p_days)
    where id = p_session;
  insert into public.navigator_paid_session_refunds (refund_key, session_id, granted_before, granted_after, used_at_refund, reserved_at_refund, used_beyond_remaining, reference_number, access_code_id)
    values (p_refund_key, p_session, v_before, v_after, v_used, v_reserved, v_over, v_code_ref, v_code_id);
  return jsonb_build_object('status', 'applied', 'session_id', p_session, 'granted_before', v_before, 'granted_after', v_after,
    'used', v_used, 'reserved', v_reserved, 'used_beyond_remaining', v_over,
    'expires_at', v_s.expires_at - make_interval(days => p_days));
end
$$;
revoke all on function public.paid_refund_one_off_pack(uuid, text, integer) from public, anon, authenticated;
grant execute on function public.paid_refund_one_off_pack(uuid, text, integer) to service_role;
commit;
