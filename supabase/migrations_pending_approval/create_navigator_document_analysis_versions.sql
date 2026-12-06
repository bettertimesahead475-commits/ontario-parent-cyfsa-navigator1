-- PENDING APPROVAL: targeted reanalysis version history (PR #232).
-- Not applied to any database. Apply to staging only after Chris approves, with a verified backup.
-- Append-only: each reanalysis adds a row with the next version_no. Earlier versions are never overwritten.
-- request_id is unique, so a retried paid request returns the version it already saved and cannot save a second one.
begin;

create table if not exists public.navigator_document_analysis_versions (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts(id) on delete cascade,
  document_id uuid not null,
  version_no integer not null check (version_no >= 1),
  request_id text not null unique check (char_length(request_id) between 8 and 128),
  report jsonb not null,
  created_at timestamptz not null default now(),
  unique (document_id, version_no)
);

create index if not exists navigator_document_analysis_versions_account_idx
  on public.navigator_document_analysis_versions (account_id, document_id);

alter table public.navigator_document_analysis_versions enable row level security;
revoke all on public.navigator_document_analysis_versions from anon, authenticated;

commit;
