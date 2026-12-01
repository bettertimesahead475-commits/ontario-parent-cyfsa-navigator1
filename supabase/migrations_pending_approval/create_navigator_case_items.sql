-- CASE WORKSPACE ITEMS (analyzer-to-workspace synchronization)
-- STATUS: PREPARED AND NOT APPLIED. Production (staging-named project) needs separate approval.
-- Creates:
--   1. public.navigator_case_items         one row per analysed point, with its source location and verification
--   2. public.navigator_case_analysis_syncs one row per (matter, analysis): a repeat sync is a no-op
-- Purpose: store analyzer output inside a case without re-running any analysis or model call.
-- Duplicate prevention: unique (matter_id, fingerprint, content_hash). Same point with different wording is
-- stored as a conflict row (conflict_of), never overwriting the earlier row.
-- Parent notes live in parent_note and are never written by the sync path.
-- Rollback: create_navigator_case_items.down.sql (drops only these two new tables).

begin;

create table if not exists public.navigator_case_items (
  id uuid primary key default gen_random_uuid(),
  matter_id uuid not null references public.navigator_matters(id) on delete cascade,
  account_id uuid not null references public.accounts(id) on delete cascade,
  kind text not null check (kind in (
    'RIGHTS_CONCERN', 'PROCEDURAL_CONCERN', 'ALLEGATION', 'EVENT', 'PARTY', 'COURT_FILE_NUMBER',
    'LEGAL_CHECK', 'DISPUTED_STATEMENT', 'EVIDENCE_GAP', 'EVIDENCE_TO_GATHER', 'QUESTION_FOR_LAWYER', 'SUGGESTED_ACTION'
  )),
  title text not null check (char_length(title) between 1 and 300),
  description text not null check (char_length(description) between 1 and 4000),
  quote text check (quote is null or char_length(quote) <= 2000),
  verification text not null check (verification in ('VERBATIM_IN_DOCUMENT', 'ANALYZER_ASSERTION')),
  event_date text check (event_date is null or char_length(event_date) <= 100),
  page_number integer check (page_number is null or page_number > 0),
  paragraph_number integer check (paragraph_number is null or paragraph_number > 0),
  start_offset integer check (start_offset is null or start_offset >= 0),
  end_offset integer check (end_offset is null or end_offset >= 0),
  legal_reference text check (legal_reference is null or char_length(legal_reference) <= 300),
  suggested_action text check (suggested_action is null or char_length(suggested_action) <= 2000),
  analyzer_severity text check (analyzer_severity is null or char_length(analyzer_severity) <= 60),
  analysis_mode text not null check (analysis_mode in ('basic', 'deep')),
  analysis_id text not null check (char_length(analysis_id) between 1 and 120),
  document_id text not null check (char_length(document_id) between 1 and 200),
  fingerprint text not null check (fingerprint ~ '^[0-9a-f]{8}$'),
  content_hash text not null check (content_hash ~ '^[0-9a-f]{8}$'),
  conflict_of uuid references public.navigator_case_items(id) on delete set null,
  parent_note text check (parent_note is null or char_length(parent_note) <= 1000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint navigator_case_items_identity unique (matter_id, fingerprint, content_hash)
);

create index if not exists navigator_case_items_matter_fingerprint_idx
  on public.navigator_case_items (matter_id, fingerprint);

create table if not exists public.navigator_case_analysis_syncs (
  matter_id uuid not null references public.navigator_matters(id) on delete cascade,
  analysis_id text not null check (char_length(analysis_id) between 1 and 120),
  account_id uuid not null references public.accounts(id) on delete cascade,
  item_count integer not null check (item_count >= 0),
  duplicate_count integer not null check (duplicate_count >= 0),
  conflict_count integer not null check (conflict_count >= 0),
  created_at timestamptz not null default now(),
  primary key (matter_id, analysis_id)
);

alter table public.navigator_case_items enable row level security;
alter table public.navigator_case_analysis_syncs enable row level security;

commit;
