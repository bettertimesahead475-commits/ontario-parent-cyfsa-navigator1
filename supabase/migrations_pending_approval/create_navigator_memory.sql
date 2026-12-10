-- DRAFT. NOT APPLIED. Pending owner approval, a verified backup, and confirmation of the target database.
-- Navigator assistant memory: structured, source-linked notes from what the parent said, which they can view,
-- confirm, correct and delete. Records are versioned and never overwritten: corrections insert a new row and mark
-- the old one superseded. All writes go through navigator_memory_apply, which applies a batch in one transaction,
-- serializes writers per owner and case, and rejects stale versions.
-- Access model matches chatbot_sessions: Firebase authenticates users (auth.uid() is NULL), RLS is on with no
-- anon or authenticated policies, and server-side Pages Functions (service role) filter every query by user_id.
-- Rollback: rollback_navigator_memory.sql

begin;

create table if not exists public.navigator_memory (
  id uuid primary key,
  user_id text not null,
  case_id uuid null,
  category text not null check (category in ('court_date', 'deadline', 'court_order', 'custody_access', 'protection_finding',
    'legal_obligation', 'safety_restriction', 'person', 'child', 'event', 'document', 'preference', 'goal', 'fact')),
  content text not null check (char_length(content) between 3 and 400),
  slot text null check (slot is null or char_length(slot) <= 80),
  value text null check (value is null or char_length(value) <= 80),
  assertion text not null check (assertion in ('stated', 'belief', 'allegation', 'disputed', 'question')),
  attributed_to text null check (attributed_to is null or char_length(attributed_to) <= 60),
  confidence numeric(3, 2) not null check (confidence between 0 and 1),
  verification text not null check (verification in ('user_reported', 'needs_confirmation', 'user_confirmed', 'document_supported')),
  status text not null default 'active' check (status in ('active', 'superseded', 'retracted')),
  source text not null check (source in ('user_stated', 'user_edited')),
  source_quote text null check (source_quote is null or char_length(source_quote) <= 400),
  source_session_id uuid null references public.chatbot_sessions(id) on delete set null,
  source_message_id uuid null references public.chatbot_messages(id) on delete set null,
  supporting_document_ids text[] not null default '{}' check (cardinality(supporting_document_ids) <= 5),
  supersedes uuid null references public.navigator_memory(id) on delete set null,
  superseded_by uuid null references public.navigator_memory(id) on delete set null,
  conflicts_with uuid[] not null default '{}' check (cardinality(conflicts_with) <= 10),
  version integer not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists navigator_memory_owner_case_idx on public.navigator_memory (user_id, case_id, status, created_at);
create index if not exists navigator_memory_source_message_idx on public.navigator_memory (source_message_id) where source_message_id is not null;

alter table public.navigator_memory enable row level security;
revoke all on public.navigator_memory from public, anon, authenticated;
-- Explicit, so the server role works on a database without default table grants.
grant select, insert, update, delete on public.navigator_memory to service_role;

-- p_ops: [{op:'insert', record:{...}} | {op:'supersede', id, version, by} | {op:'retract'|'restore', id, version}
--         | {op:'patch', id, version, set:{verification?, confidence?, conflicts_with?, supporting_document_ids?, assertion?}}]
create or replace function public.navigator_memory_apply(p_user_id text, p_case_id uuid, p_ops jsonb)
returns setof public.navigator_memory
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  op jsonb;
  rec jsonb;
  touched uuid[] := '{}';
  target uuid;
  n integer;
begin
  if p_user_id is null or length(p_user_id) = 0 or jsonb_typeof(p_ops) <> 'array' or jsonb_array_length(p_ops) > 50 then
    raise exception 'MEMORY_INVALID' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_user_id || ':' || coalesce(p_case_id::text, 'general'), 0));

  for op in select * from jsonb_array_elements(p_ops) loop
    if op->>'op' = 'insert' then
      rec := op->'record';
      insert into public.navigator_memory (id, user_id, case_id, category, content, slot, value, assertion, attributed_to,
        confidence, verification, status, source, source_quote, source_session_id, source_message_id,
        supporting_document_ids, supersedes, conflicts_with)
      values ((rec->>'id')::uuid, p_user_id, p_case_id, rec->>'category', rec->>'content', rec->>'slot', rec->>'value',
        rec->>'assertion', rec->>'attributed_to', (rec->>'confidence')::numeric, rec->>'verification', 'active', rec->>'source',
        rec->>'source_quote', (rec->>'source_session_id')::uuid, (rec->>'source_message_id')::uuid,
        coalesce(array(select jsonb_array_elements_text(rec->'supporting_document_ids')), '{}'),
        (rec->>'supersedes')::uuid,
        coalesce(array(select jsonb_array_elements_text(rec->'conflicts_with'))::uuid[], '{}'));
      touched := touched || (rec->>'id')::uuid;
    else
      target := (op->>'id')::uuid;
      update public.navigator_memory m set
        status = case op->>'op' when 'supersede' then 'superseded' when 'retract' then 'retracted' when 'restore' then 'active' else m.status end,
        superseded_by = case op->>'op' when 'supersede' then (op->>'by')::uuid when 'restore' then null else m.superseded_by end,
        verification = case when op->>'op' = 'patch' and op->'set' ? 'verification' then op->'set'->>'verification' else m.verification end,
        confidence = case when op->>'op' = 'patch' and op->'set' ? 'confidence' then (op->'set'->>'confidence')::numeric else m.confidence end,
        assertion = case when op->>'op' = 'patch' and op->'set' ? 'assertion' then op->'set'->>'assertion' else m.assertion end,
        conflicts_with = case when op->>'op' = 'patch' and op->'set' ? 'conflicts_with'
          then coalesce(array(select jsonb_array_elements_text(op->'set'->'conflicts_with'))::uuid[], '{}') else m.conflicts_with end,
        supporting_document_ids = case when op->>'op' = 'patch' and op->'set' ? 'supporting_document_ids'
          then coalesce(array(select jsonb_array_elements_text(op->'set'->'supporting_document_ids')), '{}') else m.supporting_document_ids end,
        version = m.version + 1,
        updated_at = now()
      where m.id = target and m.user_id = p_user_id and m.case_id is not distinct from p_case_id
        and m.version = (op->>'version')::integer
        and op->>'op' in ('supersede', 'retract', 'restore', 'patch');
      get diagnostics n = row_count;
      if n <> 1 then
        raise exception 'MEMORY_CONFLICT' using errcode = '40001';
      end if;
      touched := touched || target;
    end if;
  end loop;

  if (select count(*) from public.navigator_memory where user_id = p_user_id and case_id is not distinct from p_case_id and status = 'active') > 200 then
    raise exception 'MEMORY_FULL' using errcode = '54000';
  end if;
  return query select * from public.navigator_memory where id = any(touched) and user_id = p_user_id;
end;
$$;

revoke all on function public.navigator_memory_apply(text, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.navigator_memory_apply(text, uuid, jsonb) to service_role;

commit;
