-- Rollback for create_navigator_memory.sql. Deletes every stored assistant memory. Requires owner approval.
begin;
drop function if exists public.navigator_memory_apply(text, uuid, jsonb);
drop table if exists public.navigator_memory;
commit;
