/**
 * Pure summary of trust-path orders for the admin console and the analytics dashboard.
 * Field names are contractual; the analytics thread reads them. Two money figures are kept apart on purpose:
 *   - verifiedRevenueCad: approved by the owner after the deposit was checked, not refunded. This is revenue.
 *   - pendingVerificationCad: customer-confirmed, not yet verified, not suspended. This is NOT revenue.
 * Access granted (codes issued and redeemed) is counted separately and is never treated as revenue.
 */
export type RevenuePayment = {
  reference_number: string; plan: string; amount: number | string; status: string;
  customer_confirmed_at?: string | null; trust_suspended_at?: string | null;
};
export type RevenueCode = { reference_number: string | null; used_at: string | null };

export type TrustSummary = {
  verifiedRevenueCad: number;
  verifiedOrderCount: number;
  pendingVerificationCad: number;
  pendingVerificationOrderCount: number;
  unconfirmedPendingOrderCount: number;
  suspendedOrderCount: number;
  refundedOrderCount: number;
  refundedCad: number;
  accessCodesIssued: number;
  accessCodesRedeemed: number;
};

const money = (v: number | string | null | undefined) => {
  const n = typeof v === 'number' ? v : Number.parseFloat(String(v ?? ''));
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
};

export function summarizeTrustPayments(payments: RevenuePayment[], codes: RevenueCode[], refunded: Set<string>): TrustSummary {
  const s: TrustSummary = {
    verifiedRevenueCad: 0, verifiedOrderCount: 0, pendingVerificationCad: 0, pendingVerificationOrderCount: 0,
    unconfirmedPendingOrderCount: 0, suspendedOrderCount: 0, refundedOrderCount: 0, refundedCad: 0,
    accessCodesIssued: codes.length, accessCodesRedeemed: codes.filter((c) => !!c.used_at).length,
  };
  for (const p of payments) {
    const amount = money(p.amount);
    if (refunded.has(p.reference_number)) { s.refundedOrderCount++; s.refundedCad = money(s.refundedCad + amount); continue; }
    if (p.status === 'approved') { s.verifiedOrderCount++; s.verifiedRevenueCad = money(s.verifiedRevenueCad + amount); continue; }
    if (p.status !== 'pending') continue;
    if (p.trust_suspended_at) { s.suspendedOrderCount++; continue; }
    if (p.customer_confirmed_at) { s.pendingVerificationOrderCount++; s.pendingVerificationCad = money(s.pendingVerificationCad + amount); }
    else s.unconfirmedPendingOrderCount++;
  }
  return s;
}
