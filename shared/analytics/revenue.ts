// Revenue derived from authoritative payment rows. Pure. Checkout initiation is never revenue.
// Settlement logic is not touched: this only reads rows that already exist.

export const CONFIRMED_STATUSES = ['approved', 'activated'] as const;
/** A pending payment older than this is treated as an abandoned checkout, not an in-progress one. */
export const PENDING_WINDOW_HOURS = 24;

export interface PaymentRow {
  reference_number: string;
  amount: number | string | null;
  plan: string | null;
  status: string | null;
  submitted_at: string | null;
  approved_at?: string | null;
}

export interface RevenueInput {
  rows: PaymentRow[];
  now: Date;
  /**
   * Reference numbers known to be refunded, from the authoritative audit store. `null` means refund data could not be
   * read, and refunds are reported as unavailable rather than zero.
   */
  refundedReferences: Set<string> | null;
}

export interface RevenueSummary {
  confirmedCount: number;
  grossConfirmed: number;
  refunds: number | null;
  refundsReason: string | null;
  netCollected: number | null;
  averageTransaction: number | null;
  byPlan: Record<string, { count: number; amount: number }>;
  pendingWithinWindow: number;
  abandonedCheckouts: number;
  /** Confirmed revenue that can be tied to a verified campaign. Not stored in this version. */
  attributedRevenue: null;
  attributedRevenueReason: string;
  unattributedRevenue: number;
  /** One entry per confirmed payment, for period bucketing. Reference numbers are not included. */
  confirmed: { at: string; amount: number; plan: string }[];
}

export function money(value: number | string | null | undefined): number {
  const n = typeof value === 'number' ? value : Number.parseFloat(String(value ?? '0'));
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}

export function deriveRevenue(input: RevenueInput): RevenueSummary {
  const windowStart = input.now.getTime() - PENDING_WINDOW_HOURS * 3600_000;
  const seen = new Set<string>();
  const confirmed: RevenueSummary['confirmed'] = [];
  const byPlan: RevenueSummary['byPlan'] = {};
  let pendingWithinWindow = 0;
  let abandonedCheckouts = 0;
  let gross = 0;

  for (const row of input.rows) {
    // Duplicate payment rows (retries) count once per reference number.
    if (seen.has(row.reference_number)) continue;
    seen.add(row.reference_number);
    const status = String(row.status ?? '');
    if ((CONFIRMED_STATUSES as readonly string[]).includes(status)) {
      const amount = money(row.amount);
      const plan = row.plan || 'unknown';
      const at = row.approved_at || row.submitted_at || input.now.toISOString();
      gross += amount;
      byPlan[plan] = { count: (byPlan[plan]?.count ?? 0) + 1, amount: money((byPlan[plan]?.amount ?? 0) + amount) };
      confirmed.push({ at, amount, plan });
    } else if (status === 'pending') {
      const submitted = row.submitted_at ? Date.parse(row.submitted_at) : Number.NaN;
      if (Number.isFinite(submitted) && submitted >= windowStart) pendingWithinWindow++;
      else abandonedCheckouts++;
    }
  }

  const grossConfirmed = money(gross);
  let refunds: number | null = null;
  let refundsReason: string | null = null;
  if (input.refundedReferences === null) {
    refundsReason = 'Refund records could not be read from the authoritative audit store.';
  } else {
    // Only confirmed payments can be refunded, and each reference is counted once.
    const countedRefs = new Set<string>();
    let total = 0;
    for (const row of input.rows) {
      if (countedRefs.has(row.reference_number)) continue;
      const isConfirmed = (CONFIRMED_STATUSES as readonly string[]).includes(String(row.status ?? ''));
      if (isConfirmed && input.refundedReferences.has(row.reference_number)) {
        countedRefs.add(row.reference_number);
        total += money(row.amount);
      }
    }
    refunds = money(total);
  }
  const netCollected = refunds === null ? null : money(grossConfirmed - refunds);
  const confirmedCount = confirmed.length;
  const averageTransaction = confirmedCount === 0 ? null : money(grossConfirmed / confirmedCount);

  return {
    confirmedCount,
    grossConfirmed,
    refunds,
    refundsReason,
    netCollected,
    averageTransaction,
    byPlan,
    pendingWithinWindow,
    abandonedCheckouts,
    attributedRevenue: null,
    attributedRevenueReason:
      'Revenue is not linked to a campaign in this version: campaign tags are kept per page view only, so no payment can be tied to a campaign.',
    unattributedRevenue: grossConfirmed,
    confirmed,
  };
}

/** Period bucket key for a timestamp. day: YYYY-MM-DD, week: the Monday (UTC) of its ISO week, month: YYYY-MM. */
export function bucketKey(iso: string, period: 'day' | 'week' | 'month'): string | null {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  const d = new Date(t);
  if (period === 'month') return d.toISOString().slice(0, 7);
  if (period === 'day') return d.toISOString().slice(0, 10);
  const day = (d.getUTCDay() + 6) % 7; // Monday = 0
  const monday = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day));
  return monday.toISOString().slice(0, 10);
}
