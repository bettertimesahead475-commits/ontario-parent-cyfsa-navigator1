-- Rollback for create_navigator_case_assessments.sql. Drops the settlement exceptions and the assessment table.
-- Stored reports and their exception records are lost with them; take a backup first if any must be kept.

-- Settlement exceptions depend on the assessment table; drop them first.
drop table if exists public.navigator_settlement_exceptions;
drop table if exists public.navigator_case_assessments;
