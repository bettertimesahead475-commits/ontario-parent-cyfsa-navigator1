// Founding Family Access Initiative: proposed sponsorship terms.
// DRAFT. Amounts are proposals for owner review. Nothing on this page takes payment,
// and no entitlement or pricing code reads these values. Owner approval is required before
// any of them is offered, linked from the site, or wired to billing (see CLAUDE.md).

export const FOUNDING_CURRENCY = 'CAD';

export interface FoundingSponsorTier {
  id: string;
  amountCad: number;
  label: string;
}

// Nonexclusive: any number of sponsors may fund any tier. Tiers differ only by amount and
// recognition, never by access to family data or to case outcomes.
export const FOUNDING_SPONSOR_TIERS: readonly FoundingSponsorTier[] = [
  { id: 'tier-5k', amountCad: 5000, label: 'Supporter' },
  { id: 'tier-10k', amountCad: 10000, label: 'Partner' },
  { id: 'tier-25k', amountCad: 25000, label: 'Champion' },
  { id: 'tier-50k', amountCad: 50000, label: 'Founding Partner' },
  { id: 'tier-100k', amountCad: 100000, label: 'Founding Patron' },
];

// Every tier receives the same benefits. Higher amounts do not buy a larger say.
export const FOUNDING_SPONSOR_BENEFITS: readonly string[] = [
  'An annual aggregate impact summary with no family-level detail (see the reporting rules in the design document).',
  'Name recognition on the initiative page only with written consent from the sponsor, and only at the sponsor\'s chosen wording.',
  'An invitation to a sponsor briefing on how the initiative works.',
];

// What sponsors never receive. Each line is a rule, not a preference, and the page must show all of them.
export const FOUNDING_SPONSOR_EXCLUSIONS: readonly string[] = [
  'No access to any family\'s data, documents, case information, analyses or identities.',
  'No say in who receives access. Eligibility uses published criteria applied by the platform, and the size of a sponsorship does not change it.',
  'No influence over any analysis, output, legal information or advice given to any parent.',
  'No ability to select, rank or single out any family.',
  'No promise of free access now. Sponsorship funds the initiative as it is built, and it does not guarantee that any family receives access.',
];

export const FOUNDING_STATUS_NOTICE =
  'Draft proposal. Amounts are not yet offered for sale, and no payment is accepted from this page.';

export const FOUNDING_DISCLAIMERS: readonly string[] = [
  'CYFSA Navigator provides information and document tools. It is not a law firm and does not provide legal advice.',
  'Sponsorship does not affect any family\'s case, and no sponsor can influence a court, a society or a decision about a child.',
  'Whether any contribution is tax-deductible or tax-receipted has not been confirmed and must be reviewed by counsel before any offer.',
];

export function formatFoundingAmount(amountCad: number): string {
  return '$' + amountCad.toLocaleString('en-CA') + ' ' + FOUNDING_CURRENCY;
}
