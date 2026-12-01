-- Rollback for create_navigator_case_assessments.sql. Drops only the assessment table.
-- Stored reports are lost with it; take a backup first if any must be kept.
drop table if exists public.navigator_case_assessments;
