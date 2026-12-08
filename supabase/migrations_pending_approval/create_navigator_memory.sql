-- DRAFT. NOT APPLIED. Pending owner approval, a verified backup, and confirmation of the target database.
-- Navigator assistant memory: short notes the parent stated explicitly, which they can view, edit and delete.
-- Access model matches chatbot_sessions: Firebase authenticates users (auth.uid() is NULL), RLS is on with no
-- anon or authenticated policies, and server-side Pages Functions filter every query by user_id.
-- Rollback: rollback_navigator_memory.sql

begin;

create table if not exists public.navigator_memory (
  id uuid primary key default gen_random_uuid(),
  user_id text not null,
  case_id uuid null,
  kind text not null check (kind in ('fact', 'date', 'person', 'preference', 'issue', 'document', 'goal')),
  content text not null check (char_length(content) between 3 and 400),
  source text not null default 'user_stated' check (source in ('user_stated', 'user_edited')),
  source_session_id uuid null references public.chatbot_sessions(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists navigator_memory_owner_case_idx on public.navigator_memory (user_id, case_id, created_at);

alter table public.navigator_memory enable row level security;
revoke all on public.navigator_memory from anon, authenticated;

commit;
