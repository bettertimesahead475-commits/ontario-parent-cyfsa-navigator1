-- Applied to nxfhvebzzobegubefcda on 2026-12-06 (Claude), after a verified backup.
-- The project removes default privileges, so new tables need explicit grants to service_role (the role the app uses),
-- exactly as the existing case tables have. anon and authenticated get nothing (RLS on, no policies).
-- Rollback: revoke select, insert, update, delete on the same tables from service_role.
grant select, insert, update, delete on public.navigator_case_documents, public.navigator_case_items,
  public.navigator_case_analysis_syncs, public.navigator_case_assessments, public.navigator_settlement_exceptions,
  public.chatbot_sessions, public.chatbot_messages, public.chatbot_usage_metrics to service_role;
