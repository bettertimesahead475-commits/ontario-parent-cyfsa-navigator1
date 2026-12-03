-- ROLLBACK for create_analytics_events.sql. Refuses while the table holds rows, so collected aggregates are never dropped
-- by accident. Owner approval is required to remove a non-empty table (run the explicit delete below, then this file).
begin;

do $$
declare
  n bigint;
begin
  select count(*) into n from public.analytics_events;
  if n > 0 then
    raise exception 'refusing rollback: analytics_events holds % rows; owner approval required', n;
  end if;
end $$;

drop function if exists public.analytics_purge_expired(integer);
drop table if exists public.analytics_events;

commit;
