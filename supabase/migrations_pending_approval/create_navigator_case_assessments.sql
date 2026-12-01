-- Final Case Assessment reports, one per case per exact source set (sha256 of the packet).
-- PENDING OWNER APPROVAL: not applied to any database. Depends on create_navigator_case_items.sql
-- (public.navigator_matters, public.accounts). Apply only after a verified backup.
--
-- Access is owner-only through the server, which uses the service role. RLS is enabled with NO policies,
-- so anon and authenticated roles see no rows (deny by default).

create table if not exists public.navigator_case_assessments (
  id uuid primary key default gen_random_uuid(),
  matter_id uuid not null references public.navigator_matters(id) on delete cascade,
  account_id uuid not null references public.accounts(id) on delete cascade,
  packet_fingerprint text not null check (packet_fingerprint ~ '^[0-9a-f]{64}$'),
  status text not null check (status in ('running', 'generated', 'completed', 'failed')),
  source_count integer not null check (source_count between 0 and 5000),
  request_id text check (request_id is null or char_length(request_id) between 8 and 128),
  session_id text check (session_id is null or char_length(session_id) <= 64),
  reservation_id text check (reservation_id is null or char_length(reservation_id) <= 128),
  report jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- One assessment per source set per case: a repeat request finds this row and cannot charge again.
  constraint navigator_case_assessments_packet_unique unique (matter_id, packet_fingerprint),
  -- A report exists before it is ever marked generated or completed.
  constraint navigator_case_assessments_report_required check (status not in ('generated', 'completed') or report is not null)
);

create index if not exists navigator_case_assessments_account_idx on public.navigator_case_assessments (account_id);

alter table public.navigator_case_assessments enable row level security;
