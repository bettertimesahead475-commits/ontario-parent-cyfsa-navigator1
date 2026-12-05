-- DRAFT ROLLBACK. NOT APPLIED. Drops only the chatbot tables created by create_legal_chatbot_tables.sql.
-- It does not touch analyzer, case, payment or access tables. Take a verified backup before running it.
begin;
drop table if exists public.chatbot_usage_metrics;
drop table if exists public.chatbot_messages;
drop table if exists public.chatbot_sessions;
commit;
