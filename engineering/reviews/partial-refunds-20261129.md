# Partial refunds (pending Migration H): owner review brief, 2026-11-29

Owner authorization: PR #184 comment 7228793215 (feature preparation and a PR only). Nothing here is applied, deployed
or used on a real order. No money moves: the console records a refund, and the administrator returns the funds by
Interac e-Transfer.

## What the administrator sees

- **Record full refund** (unchanged action, clearer label): returns everything still refundable, expires unused codes and
  revokes the linked access, as before.
- **Record partial refund** (approved orders only): the administrator types an amount in CAD. The console first asks the
  server for a preview and shows, before anything is recorded:
  - amount paid, refunds already recorded, and what stays refundable after this one;
  - analyses purchased, consumed, reserved (in progress) and unused;
  - what this refund removes (unused analyses, or days on a monthly plan);
  - warnings: pack already fully consumed; the refund is worth more analyses than remain unused (the balance would go
    negative, so the shortfall is not taken back); the refund exceeds the value of the unused analyses; access already ended.
- A reason is required for every refund. Actor (administrator email) and reason are stored with the amount.

## Adjustment rule (for your approval)

All amounts are integer cents. `refunded` is the cumulative amount refunded on the order, including this refund.

| Plan | Rule | Example |
|---|---|---|
| One-off pack (Basic, AnalyzerBasic 3; Premium, AnalyzerPremium 5) | In total, `floor(pack × refunded ÷ paid)` analyses are removed, only from analyses still unused. Consumed and in-progress analyses are never taken back; any shortfall is recorded and shown, never charged. Days are not changed | Premium 49.99, refund 20.00: floor(5 × 2000 ÷ 4999) = 2 removed, 3 kept |
| Monthly plan | In total, `floor(30 × refunded ÷ paid)` days are removed, never more than the whole days still left (the ledger records the days actually removed; the customer keeps any part day). A later full refund of the same month takes back only the rest of its 30 days. Analyses are unchanged | Pro 149.00, refund 74.50: 15 days removed; a full refund afterwards removes the other 15 |

Rounding is always down on what is removed, so the customer keeps the fraction. Successive partial refunds use the
cumulative total, so two refunds of 10.00 remove the same as one of 20.00.

## Rules that always hold

- A partial refund is refused if it exceeds what is still refundable, or if it equals it (the full refund is an explicit,
  separate choice). After partial refunds, a full refund records and emails only the remainder.
- Cumulative refunds can never exceed the amount paid (database check constraint plus a per-order lock).
- A partial refund needs an activated order; an unpaid or not-yet-activated order can only be fully refunded.
- A partial refund is refused (`pack_refunded`) once a pack refund (`paid_refund_one_off_pack`, key `<reference>:<code>`)
  has taken back that order's pack, so one pack is never taken back twice (Migration Engineer finding (a): 10 -> 5 -> 3).
  Checked under the session lock that the pack refund holds, from a stored link and never from the receipt key text
  (requalification rounds 2 and 3: padded, lowercase, tab/NBSP, unrelated-prefix and empty-suffix keys, and a reference
  containing ':', all fooled key parsing). H's `paid_refund_one_off_pack` writes a receipt only when the key is exactly
  `<stored reference>:<code id>` of a used access code of that session, and stores that code and its order in
  `navigator_paid_session_refunds.reference_number` and `access_code_id` (new columns added by H; E's files are unchanged).
  Any other key writes nothing and answers `not_linked`. H links receipts written before it by the same exact match; a
  receipt still unlinked (or written later by E's function after an E re-apply) makes every partial refund on its
  session answer 409 `PACK_REFUND_UNLINKED`, fail closed, until it is reviewed.
  Receipts can only be written by that function: H makes it `security definer` and revokes service_role's direct
  insert, update, delete and truncate on `navigator_paid_session_refunds` (requalification round 4: a directly inserted
  receipt with a forged link made an order that was never refunded answer 409). No application code writes that table
  (checked on this branch, #181, #202, #211 and the RC). The rollback gives back E's `select, insert` grant.
- One database transaction records the amount and applies the adjustment. A repeated request with the same idempotency key
  returns the first result, changes nothing and queues no second email. The console keeps the key for a retry of the
  same amount until it succeeds.
- Locks: the order's reference (shared with code redemption) and then the session (shared with analysis reservations and
  the E top-up refund), so approval, activation, analyses and refunds of one order cannot interleave.
- Revenue reporting counts the amount actually returned (partial refunds in cents; a fully refunded order at what was paid).
- The refund-confirmation email states the amount actually returned; a partial one says access continues.

## Built on #202's qualified E

E here is exactly #202's qualified E at `8034750`: apply `57f6fea9…`, preflight `a6e7a78a…`, rollback `74aa1be7…`
(SHA-256, unchanged by H). E's old-app guard `guard_stacked_paid_session_reduction` stays. H lowers the allowance or end
date of a stacked session only inside `paid_record_refund`, which opts in the same way `paid_refund_one_off_pack` does
(`navigator.e_pack_refund`, transaction-local) and writes its ledger row in the same transaction. Without that opt-in the
guard refuses H's topped-up and cumulative-limit refunds (2 tests fail). H's copy of `paid_refund_one_off_pack`, and its
rollback copy, keep the guard opt-in. H's preflight now also requires the guard and #202's `paid_refund_one_off_pack`
fingerprint (`e58053f1…`). H SHA-256: apply `ae9c5bcc…`, preflight `4e5ab672…`, rollback `b0533a9f…`, verify `3d8265e4…`.

The harness now reloads PostgREST's schema cache a second time after each migration. Before this, a reload left over
from an earlier migration could finish late and leave the email outbox missing (1 in 3 to 1 in 5 runs of the pre-H test
failed, on the old head too).

## Evidence

Disposable PostgreSQL 16 behind the real PostgREST 12.2.3, with the live-schema baseline, G, P, D, the credit
reservation functions, E and the email outbox (F); only Firebase verification is stubbed.
`tests/devin/partial-refunds.pg.test.ts`: 25/25 pass (the 12 original tests fail on the code before this change; the
noncanonical-key, ':'-reference and pre-H-receipt tests fail on `363a14f`; the direct-write test fails on `4474905`). With #202's E:
32 files and 338/338 tests pass across `tests/devin`, the admin, paid-session and usage-counter API tests and the admin console.

- Before H: a partial refund is refused (501) and changes nothing; a full refund works as before.
- Amount in cents, actor and reason in the ledger; proportional removal; access kept; revenue and email show the amount.
- Same key twice (sequentially and concurrently): applied once, one email.
- Cumulative limit; equal-to-remainder refused; full refund afterwards returns only the remainder.
- Fully consumed pack and reserved analyses: nothing used or in progress is taken back; every warning shown.
- Two different partial refunds at once cannot exceed what was paid; a partial racing a full refund totals exactly what was paid.
- Unpaid and not-activated orders refused; topped-up account keeps the other pack whole; monthly plan loses days only.
- Preflight passes on E and fails once H is applied; the rollback refuses while it would give back removed analyses,
  and, when told to, restores E's functions exactly (same fingerprints).

Admin console test: the preview shows every figure and warning, and a retry after a failed request reuses the key.

## Apply order and repair (runbook)

1. Apply E, then H, always in that order. Run `payment_partial_refunds.preflight.sql` before H; every blocking row must be ok.
2. Right after H, run `payment_partial_refunds.verify.sql`: H's three function fingerprints and E's guard, present and
   enabled (`tgenabled` O or A; a disabled guard let a direct service PATCH take 10 -> 1); every row must be ok.
3. Re-applying E (for example to repair it) puts E's `paid_reserve_credit` and `paid_refund_one_off_pack` back over H's.
   The next pack refund after a partial refund then answers `no_top_up` and leaves the analyses (8 stays 8; Migration
   Engineer finding (b)). The verify shows the two rows false; the preflight passes again. Apply H again at once, then
   run the verify again. Tested: `re-applying E alone after H is caught by the verify; E then H restores H`.
4. Record no refunds from the start of a repair until the verify shows every row ok. In that window a full refund runs
   E's pack refund, which answers `no_top_up` after a partial refund; the refund is still recorded as complete with the
   analyses and days left in place, and a retry cannot take them back. If a refund was recorded in the window anyway,
   list the refunds recorded since the repair began and give any whose pack is still in place to the owner.

## Rollback

`payment_partial_refunds.rollback.sql` drops `paid_record_refund` and restores E's `paid_reserve_credit` and
`paid_refund_one_off_pack`. It keeps the `navigator_payment_refunds` table, the record of money already returned.
It refuses while an unexpired session had analyses removed, because E would give them back; override only by owner
decision (`set navigator.allow_partial_refund_restore = 'on'`). After a rollback, a full refund of a partly refunded order
is recorded and emailed at the full price again and must be corrected by hand.

## Not addressed here

- E's reported "analyses already used" for a top-up refund can still be too low when a reservation counted at an earlier
  refund is later released (Devin Review on #181). Credits and days removed are correct. Unchanged by H.
- H must be applied after E, and its preflight must pass first. Not applied anywhere.
