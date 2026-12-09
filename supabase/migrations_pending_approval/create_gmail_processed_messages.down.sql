-- ROLLBACK for create_gmail_processed_messages.sql. NEVER run against production while
-- either table holds rows: dropping them would erase the dedupe history and could
-- cause already-alerted e-transfers to be alerted again. The guard below refuses.
begin;

-- Lock both tables before counting: a plain count does not block a concurrent insert, and the lock is held to commit.
lock table public.gmail_processed_messages, public.stale_payment_alerts in access exclusive mode;

do $$
declare
  n_processed bigint;
  n_stale bigint;
begin
  select count(*) into n_processed from public.gmail_processed_messages;
  select count(*) into n_stale from public.stale_payment_alerts;
  if n_processed > 0 or n_stale > 0 then
    raise exception 'refusing rollback: gmail_processed_messages=% stale_payment_alerts=% rows (dedupe history must be preserved)', n_processed, n_stale;
  end if;
end $$;

drop function if exists public.stale_payments_to_alert(timestamptz, integer);
drop table if exists public.gmail_processed_messages;
drop table if exists public.stale_payment_alerts;

commit;
