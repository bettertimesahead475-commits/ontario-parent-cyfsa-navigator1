-- ============================================================================
-- PENDING OWNER APPROVAL. NOT APPLIED. Do not run against production until the
-- release runbook (engineering/runbooks/RELEASE_RUNBOOK_20261203.md, section 6)
-- gate is satisfied. Run `create_gmail_processed_messages.preflight.sql` first.
--
-- Purpose: dedupe and claim tables for the payment reconciliation Worker
-- (workers/payment-reconciliation). The Express scanner (api/services/gmailAgent.ts)
-- already writes to gmail_processed_messages and stale_payment_alerts, but these
-- tables do not exist in production (read-only check, 2026-12-03).
--
-- Backward compatible with the scanner that is live today:
--   * Existing insert shape (message_id, matched_reference, outcome, alerted_at)
--     still works; claim_state defaults to 'done', so old rows are treated as
--     processed and are never re-alerted.
--   * stale_payment_alerts insert shape (reference_number) defaults to 'sent'.
--   * No existing column is renamed, dropped or retyped.
--
-- Access: RLS enabled with NO policies, and anon/authenticated privileges revoked.
-- Only service_role (which bypasses RLS) may touch these tables. Supabase grants
-- anon/authenticated by default on new public tables, so the revoke is required.
-- ============================================================================

begin;

create table if not exists public.gmail_processed_messages (
  message_id text primary key,
  matched_reference text,
  outcome text,
  alerted_at timestamptz,
  created_at timestamptz not null default now()
);

alter table public.gmail_processed_messages
  add column if not exists claim_state text not null default 'done',
  add column if not exists claim_token uuid,
  add column if not exists lease_until timestamptz;

alter table public.gmail_processed_messages
  drop constraint if exists gmail_processed_messages_claim_state_check;
alter table public.gmail_processed_messages
  add constraint gmail_processed_messages_claim_state_check check (claim_state in ('claimed', 'done'));

create index if not exists gmail_processed_messages_claimed_lease_idx
  on public.gmail_processed_messages (lease_until)
  where claim_state = 'claimed';

create table if not exists public.stale_payment_alerts (
  reference_number text primary key,
  alerted_at timestamptz,
  created_at timestamptz not null default now()
);

alter table public.stale_payment_alerts
  add column if not exists claim_state text not null default 'sent',
  add column if not exists claim_token uuid,
  add column if not exists lease_until timestamptz;

alter table public.stale_payment_alerts
  drop constraint if exists stale_payment_alerts_claim_state_check;
alter table public.stale_payment_alerts
  add constraint stale_payment_alerts_claim_state_check check (claim_state in ('claimed', 'sent'));

alter table public.gmail_processed_messages enable row level security;
alter table public.stale_payment_alerts enable row level security;

revoke all on table public.gmail_processed_messages from anon, authenticated;
revoke all on table public.stale_payment_alerts from anon, authenticated;

grant select, insert, update, delete on table public.gmail_processed_messages to service_role;
grant select, insert, update, delete on table public.stale_payment_alerts to service_role;

-- Stale-pending candidates, chosen in the database: already-alerted payments are excluded here, so a backlog
-- of sent alerts can never take the batch. Ordered and limited so each run sees the same bounded set.
create or replace function public.stale_payments_to_alert(cutoff timestamptz, max_rows integer)
returns table (reference_number text, amount numeric, plan text, notes text, submitted_at timestamptz)
language sql stable security invoker set search_path = public
as $$
  select p.reference_number, p.amount, p.plan, p.notes, p.submitted_at
  from public.payments p
  where p.status = 'pending' and p.submitted_at < cutoff
    and not exists (select 1 from public.stale_payment_alerts s
                    where s.reference_number = p.reference_number and s.claim_state = 'sent')
  order by p.submitted_at asc, p.reference_number asc
  limit greatest(max_rows, 0);
$$;
revoke all on function public.stale_payments_to_alert(timestamptz, integer) from public, anon, authenticated;
grant execute on function public.stale_payments_to_alert(timestamptz, integer) to service_role;

commit;

-- POST-APPLY VERIFICATION (expect the results shown):
--   select has_function_privilege('anon', 'public.stale_payments_to_alert(timestamptz, integer)', 'EXECUTE'); -- false
--   select has_table_privilege('anon', 'public.gmail_processed_messages', 'SELECT');     -- false
--   select has_table_privilege('authenticated', 'public.stale_payment_alerts', 'SELECT'); -- false
--   select relrowsecurity from pg_class where relname in ('gmail_processed_messages','stale_payment_alerts'); -- true, true
