-- PENDING APPROVAL: rollback for create_navigator_document_analysis_versions.sql.
-- Drops version history. Only run after confirming no reanalysis result needs to be kept.
begin;
drop table if exists public.navigator_document_analysis_versions;
commit;
