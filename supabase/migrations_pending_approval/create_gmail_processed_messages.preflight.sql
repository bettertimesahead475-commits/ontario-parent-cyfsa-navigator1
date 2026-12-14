-- READ-ONLY preflight for create_gmail_processed_messages.sql. Safe to run on production.
-- Expected before apply: both tables absent (or present with only the legacy columns).
-- Record the output in the runbook before applying.

select
  to_regclass('public.gmail_processed_messages') is not null as gmail_processed_messages_exists,
  to_regclass('public.stale_payment_alerts') is not null as stale_payment_alerts_exists;

-- Confirm the payments columns the reconciliation reads (read-only). Expected: six rows.
select column_name
from information_schema.columns
where table_schema = 'public' and table_name = 'payments'
  and column_name in ('reference_number', 'amount', 'plan', 'notes', 'submitted_at', 'status');
