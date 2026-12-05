-- Rollback for payments_trust_confirmation.sql. Drops only the columns that migration added.
alter table public.payments drop column if exists trust_suspended_reason;
alter table public.payments drop column if exists trust_suspended_at;
alter table public.payments drop column if exists customer_confirmed_at;
