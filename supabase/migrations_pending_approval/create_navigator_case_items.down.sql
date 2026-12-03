-- ROLLBACK for create_navigator_case_items.sql. Drops only the tables that migration created.
-- Storage objects in the private bucket must be removed separately, after a backup and confirmation.
begin;
drop table if exists public.navigator_case_documents;
drop table if exists public.navigator_case_analysis_syncs;
drop table if exists public.navigator_case_items;
commit;
