-- Rollback for create_navigator_memory.sql. Requires owner approval and an empty table.
begin isolation level read committed;
do $$
begin
  if to_regclass('public.navigator_memory') is not null then
    lock table public.navigator_memory in access exclusive mode;
    if exists (select 1 from public.navigator_memory) then
      raise exception 'MEMORY_ROLLBACK_REFUSED: navigator_memory contains rows' using errcode = '55000';
    end if;
  end if;
end;
$$;
drop function if exists public.navigator_memory_forget_chain(text, uuid);
drop function if exists public.navigator_memory_apply(text, uuid, jsonb);
drop table if exists public.navigator_memory;
drop function if exists public.navigator_memory_clear_deleted_source();
commit;
