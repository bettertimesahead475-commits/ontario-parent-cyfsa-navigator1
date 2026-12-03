-- ============================================================================
-- PENDING OWNER APPROVAL. NOT APPLIED. Do not run against production until the owner approves.
-- Preflight: create_analytics_events.preflight.sql (read-only).
--
-- Aggregate, non-identifying analytics events (engineering/specifications/ANALYTICS_AND_CONVERSION_TRACKING.md).
-- Stores only: time, an allowlisted event, an allowlisted page key, a device category, a country code, and
-- sanitized campaign tags. No user id, no email, no IP address, no path, no case or document data.
--
-- Access: RLS on with no policies; anon and authenticated are revoked. Only service_role writes and reads, through
-- the owner-only summary endpoint.
-- Retention: rows are removed after 400 days by analytics_purge_expired(), which a scheduled job calls.
-- Compatibility: new table only. No existing table, function or grant is changed.
-- ============================================================================

begin;

create table if not exists public.analytics_events (
  id bigint generated always as identity primary key,
  occurred_at timestamptz not null default now(),
  event text not null,
  page text not null,
  device text not null,
  country text,
  campaign_source text,
  campaign_medium text,
  campaign_campaign text,
  campaign_content text,
  campaign_term text,
  constraint analytics_events_event_check check (event in (
    'page_view', 'registration_completed', 'free_scan_started', 'free_scan_completed',
    'checkout_initiated', 'institutional_inquiry_submitted', 'sponsorship_inquiry_submitted')),
  constraint analytics_events_device_check check (device in ('desktop', 'mobile', 'tablet', 'unknown')),
  constraint analytics_events_country_check check (country is null or country ~ '^[A-Z]{2}$'),
  constraint analytics_events_source_check check (campaign_source is null or campaign_source in (
    'youtube', 'facebook', 'instagram', 'tiktok', 'organic_search', 'institutional_email', 'partnership', 'direct')),
  constraint analytics_events_slug_check check (
    (campaign_medium is null or campaign_medium ~ '^[a-z0-9_]{1,40}$')
    and (campaign_campaign is null or campaign_campaign ~ '^[a-z0-9_-]{1,60}$')
    and (campaign_content is null or campaign_content ~ '^[a-z0-9_-]{1,60}$')
    and (campaign_term is null or campaign_term ~ '^[a-z0-9_-]{1,60}$'))
);

create index if not exists analytics_events_occurred_at_idx on public.analytics_events (occurred_at);
create index if not exists analytics_events_event_time_idx on public.analytics_events (event, occurred_at);

alter table public.analytics_events enable row level security;
revoke all on table public.analytics_events from anon, authenticated;
grant select, insert, delete on table public.analytics_events to service_role;

create or replace function public.analytics_purge_expired(keep_days integer default 400)
returns bigint
language plpgsql
security invoker
set search_path = public
as $$
declare
  removed bigint;
begin
  if keep_days < 30 then
    raise exception 'keep_days must be at least 30';
  end if;
  delete from public.analytics_events where occurred_at < now() - make_interval(days => keep_days);
  get diagnostics removed = row_count;
  return removed;
end;
$$;

revoke all on function public.analytics_purge_expired(integer) from public, anon, authenticated;
grant execute on function public.analytics_purge_expired(integer) to service_role;

commit;

-- POST-APPLY VERIFICATION (expect the results shown):
--   select has_table_privilege('anon', 'public.analytics_events', 'SELECT');        -- false
--   select has_table_privilege('service_role', 'public.analytics_events', 'INSERT'); -- true
--   select relrowsecurity from pg_class where relname = 'analytics_events';          -- true
