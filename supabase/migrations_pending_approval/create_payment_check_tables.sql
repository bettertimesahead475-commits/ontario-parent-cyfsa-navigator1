-- ============================================================================
-- PENDING OWNER APPROVAL. Not applied. Target: the live site's database (nxfhvebzzobegubefcda, see
-- functions/api/_supabase-target.ts). Run once, in the SQL editor, after the owner approves.
-- ============================================================================
-- Tables the payment-check Worker (workers/payment-check-cron) needs. They exist in qboidsfpjuxeqtfotryj but not in the
-- live database. Columns match qboidsfpjuxeqtfotryj exactly; the primary key / unique constraint add the duplicate
-- protection the Worker's README asks for (one row per Gmail message, one stale alert per order).
-- Only the service role (the Worker) uses them: row-level security is on with no policies, and the browser roles get no
-- grants, so the anon/authenticated exposure found on the older copies (AUDIT C-1) is not repeated here.

begin;

create table if not exists public.gmail_processed_messages (
  message_id        text primary key,
  processed_at      timestamptz not null default now(),
  matched_reference text,
  outcome           text,
  alerted_at        timestamptz
);

create table if not exists public.stale_payment_alerts (
  id               uuid primary key default gen_random_uuid(),
  reference_number text not null unique,
  alerted_at       timestamptz not null default now()
);

create index if not exists gmail_processed_messages_reference_idx on public.gmail_processed_messages (matched_reference);

alter table public.gmail_processed_messages enable row level security;
alter table public.stale_payment_alerts enable row level security;
revoke all on public.gmail_processed_messages from anon, authenticated;
revoke all on public.stale_payment_alerts from anon, authenticated;
grant select, insert, update, delete on public.gmail_processed_messages to service_role;
grant select, insert, update, delete on public.stale_payment_alerts to service_role;

commit;

-- Verify (read-only):
--   select relname, relrowsecurity from pg_class
--    where relnamespace = 'public'::regnamespace and relname in ('gmail_processed_messages', 'stale_payment_alerts');  -- expect true
--   select grantee, privilege_type from information_schema.role_table_grants
--    where table_name in ('gmail_processed_messages', 'stale_payment_alerts') and grantee in ('anon', 'authenticated');  -- expect no rows
