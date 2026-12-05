-- PENDING OWNER APPROVAL. Do not apply without a verified backup and explicit authorisation.
-- Supports the flagged trust-based Interac path (functions/api/_trust-interac.ts). Additive only; no existing rows change.
alter table public.payments add column if not exists customer_confirmed_at timestamptz;
alter table public.payments add column if not exists trust_suspended_at timestamptz;
alter table public.payments add column if not exists trust_suspended_reason text;
comment on column public.payments.customer_confirmed_at is 'Customer confirmed sending the e-Transfer (trust path). Not payment verification.';
comment on column public.payments.trust_suspended_at is 'Owner suspension of the trust path for this order. Does not change status.';
