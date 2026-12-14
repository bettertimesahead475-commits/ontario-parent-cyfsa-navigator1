-- DRAFT ROLLBACK. NOT APPLIED. Requires owner approval, a verified backup, and empty chatbot tables.
-- Remove Navigator memory first, if installed.
begin isolation level read committed;
do $$
declare
  chatbot_table regclass;
  populated boolean;
begin
  for chatbot_table in
    select to_regclass(name) from unnest(array[
      'public.chatbot_sessions', 'public.chatbot_messages', 'public.chatbot_usage_metrics'
    ]) as t(name) where to_regclass(name) is not null
  loop
    execute format('lock table %s in access exclusive mode', chatbot_table);
  end loop;
  if to_regclass('public.navigator_memory') is not null then
    raise exception 'CHATBOT_ROLLBACK_REFUSED: remove Navigator memory first' using errcode = '55000';
  end if;
  for chatbot_table in
    select to_regclass(name) from unnest(array[
      'public.chatbot_sessions', 'public.chatbot_messages', 'public.chatbot_usage_metrics'
    ]) as t(name) where to_regclass(name) is not null
  loop
    execute format('select exists (select 1 from %s)', chatbot_table) into populated;
    if populated then
      raise exception 'CHATBOT_ROLLBACK_REFUSED: chatbot tables contain rows' using errcode = '55000';
    end if;
  end loop;
end;
$$;
drop table if exists public.chatbot_usage_metrics;
drop table if exists public.chatbot_messages;
drop table if exists public.chatbot_sessions;
commit;
