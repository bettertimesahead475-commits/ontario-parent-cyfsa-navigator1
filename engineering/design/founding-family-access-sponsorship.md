# Founding Family Access Initiative: sponsor-funded entitlement and aggregate reporting

Status: DRAFT for owner decision. Nothing here is built into entitlement, billing, pricing or migrations.
Branch: `feature/founding-family-access-sponsors-20261207`, cut from `main` at `fa8264f`.
Owner: Claude (design). Pricing or entitlement changes need separate owner approval (CLAUDE.md).

## 1. What is built and what is proposed

Built on this branch:
- `src/components/FoundingFamilySponsors.tsx`: the sponsorship page at `/founding-family-access`. It is not linked from
  navigation or pricing, collects no data, takes no payment, and sets `noindex` while mounted.
- `src/utils/foundingFamilyAccess.ts`: the proposed tiers (CAD 5,000 / 10,000 / 25,000 / 50,000 / 100,000), benefits,
  exclusions and disclaimers.
- `src/components/FoundingFamilySponsors.test.tsx`: 10 offline tests.

Proposed only (sections 3 to 5): the entitlement model and the aggregate reporting. No code reads or writes these.

## 2. Conflict with the live Community plans (owner decision required first)

`main` already sells "Community & Legal Clinic Sponsorship Plans" on `/pricing` (`src/components/PricingTab.tsx`):
- Community 5: CAD 2,000 per month, 5 sponsored families, checkout via `triggerCheckout("Community5")`.
- Community 10: CAD 3,500 per month, 10 sponsored families, `triggerCheckout("Community10")`.
- Community 25: CAD 7,500 per month, 25 sponsored families, `triggerCheckout("Community25")`.

Those are paid seats for named families. The Founding proposal is a nonexclusive contribution that funds access, and
it sells no seats. Both on one site would show families two sponsor routes with different meanings.

Options:
1. Keep both. Label Founding as donor-funded and Community as the paid clinic product, with the difference stated on each page.
2. Retire Community in favour of Founding. This changes pricing and needs a transition for current paying clinics.
3. Hold the Founding page until the owner decides how Community is positioned.

Recommendation: option 3 until option 1 or 2 is decided. The branch keeps the Founding page unlinked for this reason.

## 3. Sponsor-funded entitlement model (proposal)

Principle: contributions fund a pool, the pool funds grants, and no sponsor record is ever joined to a family record.

Logical entities (names are proposals; no table is created here):
- `sponsor_contribution`: `contribution_id`, `sponsor_ref` (internal ID only), `tier_id`, `amount_cad_cents`,
  `received_at`, `status` (`pledged` | `received` | `refunded`), `agreement_ref`. No family fields.
- `funding_pool`: `pool_id`, `period` (month), `funded_cad_cents`, `grant_cap`, `grants_issued`.
- `access_grant`: `grant_id`, `family_ref` (opaque random ID, not derived from the account email), `pool_id`,
  `starts_at`, `ends_at`, `eligibility_rule_version`, `decided_by` = `platform_criteria`.

Rules:
- Eligibility is decided by the platform against published, version-stamped criteria. Neither the sponsor, the amount, nor
  a sponsor request changes eligibility.
- A grant is issued only from a funded pool. If the pool is exhausted, no grant is issued, and no promise of later access is made.
- A grant is a separate entitlement type. It never debits a family's own credits and does not change the credit or
  free-usage RPCs.
- There is no join path from `sponsor_contribution` to `access_grant`. This is enforced by schema and by RLS, not only by convention.
- Uniqueness: one grant per `(family_ref, pool_id, period)`. Replays are no-ops.
- Refunds reduce the pool. Whether a refund revokes grants already issued in a funded period is an owner decision (section 6).

Preservation: existing pricing, checkout, credit RPCs, free-usage counters and RLS are not changed by this design.

Migration path: any table is a proposal to be written under `supabase/migrations_pending_approval/` with a verified
restorable backup, independent validation and owner approval. Nothing is applied through an MCP tool.

## 4. Aggregate, privacy-protected reporting (proposal)

Audience: sponsors and, if approved, the public. Sponsors never get database access.

Published metrics per period:
- `families_granted`: number of distinct `family_ref` with a grant in the period.
- `grant_days_total`: total granted days in the period.
- `pool_utilisation_pct`: granted cost divided by funded amount.

Protections:
- Minimum cell size of 10. Any count below 10 is shown as "fewer than 10". Any ratio whose denominator is below 10 is suppressed.
- Rounding to the nearest 5 for anything published externally.
- Complementary suppression: if a suppressed cell can be recovered by subtraction from a published total, that total is suppressed too.
- No family-level, matter-level, date-level, geography-level, or free-text output.
- Reports come from server-side aggregate views only.
- One report per period. No arbitrary date-range queries, to limit differencing attacks across overlapping windows.

Acceptance tests (synthetic data only, to be written when the design is approved):
- A cell of 9 is suppressed; a cell of 10 is shown.
- Externally published counts are rounded to multiples of 5.
- A suppressed cell next to a published total triggers suppression of that total.
- No reporting query can reach `access_grant` joined to `sponsor_contribution`.

## 5. Privacy, legal and governance

- Child protection information is highly sensitive. Sponsors never receive access to it, and no export includes it.
- Applicable privacy law (federal and Ontario) and counsel review are required before any launch.
- Tax status: CYFSA Navigator is not confirmed as a registered charity. Contributions are not described as tax-receipted or deductible unless counsel confirms a structure.
- Recognition of a sponsor only with its written consent.
- Conflict screening: a sponsor must not be a party to a matter, or hold any relationship with an agency or decision-maker in a matter, that the initiative could touch. The screening rule needs definition before launch.
- Retention: contribution records follow finance record rules. Grant records are minimal. `family_ref` is pseudonymous.

## 6. Open decisions for the owner (numbered)

1. Community plans versus Founding (section 2).
2. Cadence: one-time or annual, and whether the five tier amounts are fixed.
3. Pool cap and funded period length, and what happens when the pool is exhausted.
4. Eligibility criteria, who sets them, and who reviews them.
5. Charitable or receipt structure, with counsel.
6. Whether refunds revoke grants already issued in a funded period.
7. Whether sponsor names appear publicly at all, and the consent wording.
8. Contact channel. Outreach is not authorised by this branch, and the page publishes no contact address.
9. Visual review of the page against production (Antigravity) and legal review of the disclaimers.

## 7. Verification on this branch

- `src/components/FoundingFamilySponsors.test.tsx`: 10 of 10 pass.
- `tsc --noEmit -p .`: clean.
- Full suite: see the handoff note for the exact count.

## 8. Not verified

- Visual layout against production: not checked. The page reuses brand tokens, but it has not been viewed in a browser.
- Legal and tax wording: not reviewed by counsel.
- The entitlement and reporting designs have no executable tests, because nothing is built.
