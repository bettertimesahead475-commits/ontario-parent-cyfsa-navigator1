-- Rollback for create_payment_check_tables.sql. Drops only the two Worker tables; payments and access codes are untouched.
-- Stop the payment-check Worker first (or set AUTO_APPROVE_ENABLED to anything but "true"), or it will fail every run.
begin;
drop table if exists public.gmail_processed_messages;
drop table if exists public.stale_payment_alerts;
commit;
