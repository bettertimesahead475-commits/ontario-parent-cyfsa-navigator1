-- Rollback for create_navigator_memory.sql. Deletes every stored assistant memory. Requires owner approval.
begin;
drop table if exists public.navigator_memory;
commit;
