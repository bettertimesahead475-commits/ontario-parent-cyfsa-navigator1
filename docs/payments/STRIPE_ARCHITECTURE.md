# Stripe architecture (planned, not built, no credentials)

Status: design only. Nothing in this repo calls Stripe. No Stripe account, key or webhook secret exists or is requested here.
Owner approval is needed before any account is created or any live key is set.

## Why it fits the current design
- Payments are already modelled as an order (`payments`, reference `PS-…`) with a status, an amount and an owner-verified approval step.
  Stripe Checkout would replace the manual e-Transfer step, not the access model.
- Access stays in one place: `access_codes` and `navigator_paid_sessions`, redeemed through `redeem_access_code_atomic`.
  A Stripe payment should issue a code exactly as the verified path does, so nothing downstream changes.

## Target flow (when authorised)
1. `POST /api/checkout` (Cloudflare Pages Function). Creates a Stripe Checkout Session with the order's reference as `client_reference_id`
   and the plan's price. Returns the hosted URL. The order is stored as `pending` first.
2. Stripe calls `POST /api/stripe-webhook`. The handler verifies the signature with the webhook signing secret
   (Web Crypto HMAC-SHA256, constant-time compare, 5-minute timestamp tolerance), then handles `checkout.session.completed`
   and `checkout.session.async_payment_succeeded`.
3. Idempotency: store Stripe's event id and reject repeats. Move the order to `approved` only in the same transaction as the code
   insert, using the same compare-and-set pattern as `claim-purchase`. Stripe's payment is the verification, so the owner step is not needed.
4. Refunds: `charge.refunded` writes the same refund record the admin audit trail uses, so existing refund handling
   (`refundedReferences`, the expiry of unused codes) applies unchanged.
5. Disputes: `charge.dispute.created` suspends the order (`trust_suspended_at`-style flag) and expires unused codes.

## Revenue separation (same rules as the trust path)
- Verified revenue = Stripe `succeeded` and not refunded/disputed. Recorded from the webhook, not from the redirect page.
- The redirect URL is never proof of payment.
- Access granted (codes issued and redeemed) is counted separately, never as revenue.

## Security requirements
- Verify every webhook signature. Reject unsigned or stale events.
- Keep the secret key and webhook secret in Cloudflare secrets only. Never in source, logs or PR text.
- Use Stripe's test mode and test clock first. Live mode needs owner approval.
- Stripe's card data never touches this app. Checkout is hosted by Stripe.

## Owner actions before build
1. Create a Stripe account and decide the business entity and tax setup (Canada/HST).
2. Approve the test-mode build.
3. Approve live mode separately, after the test-mode checks pass.

## Costs
Stripe charges per successful card payment (no monthly fee on the standard plan). Confirm current rates before deciding.
