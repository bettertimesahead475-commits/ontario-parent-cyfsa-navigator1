-- READ-ONLY preflight for create_analytics_events.sql. Safe to run on production.
-- Expected before apply: analytics_events absent; the payments columns the revenue summary reads are present.

select to_regclass('public.analytics_events') is not null as analytics_events_exists;

select column_name
from information_schema.columns
where table_schema = 'public' and table_name = 'payments'
  and column_name in ('reference_number', 'amount', 'plan', 'status', 'submitted_at', 'approved_at');
-- expected: six rows

select to_regprocedure('public.analytics_purge_expired(integer)') is not null as purge_function_exists;
-- expected before apply: false
