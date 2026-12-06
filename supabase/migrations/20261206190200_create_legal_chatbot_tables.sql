-- DRAFT. NOT APPLIED. Pending owner approval and independent verification of the target database.
-- Creates chatbot persistence tables, separate from the analyzer tables.
-- Access model: Firebase authenticates users, not Supabase Auth, so auth.uid() is NULL.
-- RLS is enabled with no anon or authenticated policies, the same as existing private tables.
-- All reads and writes go through server-side Pages Functions with the service role, which must
-- check ownership (user_id = verified Firebase uid, and case ownership) before every query.

begin;

create table if not exists public.chatbot_sessions (
  id uuid primary key default gen_random_uuid(),
  user_id text not null,
  case_id uuid null,
  title text null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.chatbot_messages (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.chatbot_sessions(id) on delete cascade,
  user_id text not null,
  role text not null check (role in ('user', 'assistant', 'system')),
  mode text null,
  content text not null check (char_length(content) <= 20000),
  prompt_injection_detected boolean not null default false,
  created_at timestamptz not null default now()
);

create table if not exists public.chatbot_usage_metrics (
  id bigint generated always as identity primary key,
  user_id text not null,
  session_id uuid null references public.chatbot_sessions(id) on delete set null,
  feature text not null,
  input_tokens integer not null default 0 check (input_tokens >= 0),
  output_tokens integer not null default 0 check (output_tokens >= 0),
  created_at timestamptz not null default now()
);

create index if not exists chatbot_sessions_user_idx on public.chatbot_sessions (user_id, updated_at desc);
create index if not exists chatbot_messages_session_idx on public.chatbot_messages (session_id, created_at);
create index if not exists chatbot_usage_user_idx on public.chatbot_usage_metrics (user_id, created_at desc);

alter table public.chatbot_sessions enable row level security;
alter table public.chatbot_messages enable row level security;
alter table public.chatbot_usage_metrics enable row level security;

revoke all on public.chatbot_sessions, public.chatbot_messages, public.chatbot_usage_metrics from anon, authenticated;

commit;
