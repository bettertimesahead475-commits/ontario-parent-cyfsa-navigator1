-- ROLLBACK for create_navigator_case_items.sql. Drops only the two tables that migration created.
-- Run only after a backup and after confirming no other code reads these tables.
begin;
drop table if exists public.navigator_case_analysis_syncs;
drop table if exists public.navigator_case_items;
commit;
