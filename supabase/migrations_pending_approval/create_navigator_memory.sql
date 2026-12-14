-- DRAFT. NOT APPLIED. Pending owner approval, a verified backup, and confirmation of the target database.
-- Navigator assistant memory: structured, source-linked notes from what the parent said, which they can view,
-- confirm, correct and delete. Records are versioned and never overwritten: corrections insert a new row and mark
-- the old one superseded. All writes go through navigator_memory_apply, which applies a batch in one transaction,
-- serializes writers per owner and case, and rejects stale versions.
-- Firebase UIDs are text. Only the trusted Pages service role can read or delete directly (owner-filtered by
-- the server). The write RPC validates ownership without consulting any reviewer grants.
-- Preflight: create_navigator_memory.preflight.sql; verify: create_navigator_memory.verify.sql.
-- Rollback (empty only): rollback_navigator_memory.sql.

begin;

create table public.navigator_memory (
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

create index navigator_memory_owner_case_idx on public.navigator_memory (user_id, case_id, status, created_at);
create index navigator_memory_source_session_idx on public.navigator_memory (source_session_id) where source_session_id is not null;
create index navigator_memory_source_message_idx on public.navigator_memory (source_message_id) where source_message_id is not null;
create index navigator_memory_supersedes_idx on public.navigator_memory (supersedes) where supersedes is not null;
create index navigator_memory_superseded_by_idx on public.navigator_memory (superseded_by) where superseded_by is not null;

alter table public.navigator_memory enable row level security;
revoke all on public.navigator_memory from public, anon, authenticated, service_role;
grant select, delete on public.navigator_memory to service_role;
create policy navigator_memory_service_select on public.navigator_memory for select to service_role using (true);
create policy navigator_memory_service_delete on public.navigator_memory for delete to service_role using (true);

create function public.navigator_memory_clear_deleted_source()
returns trigger
language plpgsql
set search_path = pg_catalog, pg_temp
as $$
begin
  if (old.source_session_id is not null and new.source_session_id is null)
     or (old.source_message_id is not null and new.source_message_id is null) then
    new.source_quote := null;
    new.version := old.version + 1;
    new.updated_at := now();
  end if;
  return new;
end;
$$;

revoke all on function public.navigator_memory_clear_deleted_source() from public, anon, authenticated, service_role;
create trigger navigator_memory_clear_deleted_source
before update of source_session_id, source_message_id on public.navigator_memory
for each row execute function public.navigator_memory_clear_deleted_source();

-- p_ops: [{op:'insert', record:{...}} | {op:'supersede', id, version, by} | {op:'retract'|'restore', id, version}
--         | {op:'patch', id, version, set:{verification?, confidence?, conflicts_with?, supporting_document_ids?, assertion?}}]
create function public.navigator_memory_apply(p_user_id text, p_case_id uuid, p_ops jsonb)
returns setof public.navigator_memory
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  op jsonb;
  rec jsonb;
  touched uuid[] := '{}';
  target uuid;
  replacement uuid;
  source_session uuid;
  source_message uuid;
  previous_note uuid;
  n integer;
begin
  if p_user_id is null or length(p_user_id) = 0 or jsonb_typeof(p_ops) is distinct from 'array' then
    raise exception 'MEMORY_INVALID' using errcode = '22023';
  end if;
  if jsonb_array_length(p_ops) > 50 then
    raise exception 'MEMORY_INVALID' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_user_id || ':' || coalesce(p_case_id::text, 'general'), 0));

  if p_case_id is not null then
    perform 1
    from public.navigator_matters m
    join public.accounts a on a.id = m.account_id
    where m.id = p_case_id and a.firebase_uid = p_user_id and a.status = 'active'
    for share of m, a;
    if not found then
      raise exception 'MEMORY_CASE_NOT_OWNED' using errcode = '42501';
    end if;
  end if;

  for op in select * from jsonb_array_elements(p_ops) loop
    if op->>'op' = 'insert' then
      rec := op->'record';
      source_session := (rec->>'source_session_id')::uuid;
      source_message := (rec->>'source_message_id')::uuid;
      previous_note := (rec->>'supersedes')::uuid;

      if source_session is not null then
        perform 1 from public.chatbot_sessions s
        where s.id = source_session and s.user_id = p_user_id and s.case_id is not distinct from p_case_id
        for share of s;
        if not found then
          raise exception 'MEMORY_SOURCE_NOT_OWNED' using errcode = '42501';
        end if;
      end if;
      if source_message is not null then
        perform 1 from public.chatbot_messages msg
        join public.chatbot_sessions s on s.id = msg.session_id
        where msg.id = source_message and msg.user_id = p_user_id and msg.role = 'user'
          and s.user_id = p_user_id and s.case_id is not distinct from p_case_id
          and (source_session is null or s.id = source_session)
        for share of s, msg;
        if not found then
          raise exception 'MEMORY_SOURCE_NOT_OWNED' using errcode = '42501';
        end if;
      end if;
      if previous_note is not null and not exists (
        select 1 from public.navigator_memory m where m.id = previous_note
          and m.user_id = p_user_id and m.case_id is not distinct from p_case_id
      ) then
        raise exception 'MEMORY_CONFLICT' using errcode = '40001';
      end if;

      insert into public.navigator_memory (id, user_id, case_id, category, content, slot, value, assertion, attributed_to,
        confidence, verification, status, source, source_quote, source_session_id, source_message_id,
        supporting_document_ids, supersedes, conflicts_with)
      values ((rec->>'id')::uuid, p_user_id, p_case_id, rec->>'category', rec->>'content', rec->>'slot', rec->>'value',
        rec->>'assertion', rec->>'attributed_to', (rec->>'confidence')::numeric, rec->>'verification', 'active', rec->>'source',
        rec->>'source_quote', source_session, source_message,
        coalesce(array(select jsonb_array_elements_text(rec->'supporting_document_ids')), '{}'),
        previous_note,
        coalesce(array(select jsonb_array_elements_text(rec->'conflicts_with'))::uuid[], '{}'));
      touched := touched || (rec->>'id')::uuid;
    else
      target := (op->>'id')::uuid;
      if op->>'op' = 'supersede' then
        replacement := (op->>'by')::uuid;
        if replacement = target or not exists (
          select 1 from public.navigator_memory m where m.id = replacement
            and m.user_id = p_user_id and m.case_id is not distinct from p_case_id
        ) then
          raise exception 'MEMORY_CONFLICT' using errcode = '40001';
        end if;
      end if;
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

revoke all on function public.navigator_memory_apply(text, uuid, jsonb) from public, anon, authenticated, service_role;
grant execute on function public.navigator_memory_apply(text, uuid, jsonb) to service_role;

create function public.navigator_memory_forget_chain(p_user_id text, p_note_id uuid)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  note_case_id uuid;
  deleted_count integer;
begin
  select m.case_id into note_case_id from public.navigator_memory m where m.id = p_note_id and m.user_id = p_user_id;
  if not found then
    return 0;
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_user_id || ':' || coalesce(note_case_id::text, 'general'), 0));

  with recursive chain(id) as (
    select m.id from public.navigator_memory m
    where m.id = p_note_id and m.user_id = p_user_id and m.case_id is not distinct from note_case_id
    union
    select neighbor.id
    from chain c
    join public.navigator_memory current_note on current_note.id = c.id
    cross join lateral (
      select m.id from public.navigator_memory m where m.id in (current_note.supersedes, current_note.superseded_by)
        and m.user_id = p_user_id and m.case_id is not distinct from note_case_id
      union all
      select m.id from public.navigator_memory m where m.supersedes = c.id
        and m.user_id = p_user_id and m.case_id is not distinct from note_case_id
      union all
      select m.id from public.navigator_memory m where m.superseded_by = c.id
        and m.user_id = p_user_id and m.case_id is not distinct from note_case_id
    ) neighbor
  )
  delete from public.navigator_memory m
  using chain c
  where m.id = c.id and m.user_id = p_user_id and m.case_id is not distinct from note_case_id;
  get diagnostics deleted_count = row_count;
  return deleted_count;
end;
$$;

revoke all on function public.navigator_memory_forget_chain(text, uuid) from public, anon, authenticated, service_role;
grant execute on function public.navigator_memory_forget_chain(text, uuid) to service_role;

commit;
