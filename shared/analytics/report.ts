// Aggregate analytics report: counts, conversion rates, time series, export. Pure.
// Zero activity is reported as 0. Missing data is reported as null with a reason. The two are never conflated.
import { bucketKey, type RevenueSummary } from './revenue';
import { EVENT_NAMES, type AnalyticsEvent, type EventName } from './events';

export const LIMITATIONS = [
  'Unique visitors are not measured here. Use the Cloudflare Web Analytics dashboard for unique visitors.',
  'Campaign tags are kept per page view only. Registrations and purchases are not linked to a campaign, so campaign revenue is unavailable.',
  'Self-declared UTM tags can be wrong or missing. Unrecognized tags are dropped, and dropped tags are counted, not stored.',
  'Refunds are read from the admin audit store. If that store cannot be read, refunds are reported as unavailable.',
  'Pending checkouts older than 24 hours are counted as abandoned, not as pending.',
];

export interface StoredEvent {
  occurred_at: string;
  event: EventName;
  page: string;
  device: string;
  country: string | null;
  campaign_source: string | null;
  campaign_medium: string | null;
  campaign_campaign: string | null;
  campaign_content: string | null;
  campaign_term: string | null;
}

export interface SummaryInput {
  from: string;
  to: string;
  period: 'day' | 'week' | 'month';
  generatedAt: Date;
  /** null when the events table could not be read. */
  events: StoredEvent[] | null;
  eventsUnavailableReason?: string;
  revenue: RevenueSummary | null;
  revenueUnavailableReason?: string;
}

function ratio(numerator: number | null, denominator: number | null): { value: number | null; reason: string | null } {
  if (numerator === null || denominator === null) return { value: null, reason: 'Source data unavailable.' };
  if (denominator === 0) return { value: null, reason: 'No activity in the denominator for this period.' };
  return { value: Math.round((numerator / denominator) * 10000) / 100, reason: null };
}

function countBy<T extends string>(items: T[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const i of items) out[i] = (out[i] ?? 0) + 1;
  return out;
}

export function buildSummary(input: SummaryInput) {
  const evs = input.events;
  const counts: Record<string, number | null> = {};
  for (const name of EVENT_NAMES) counts[name] = evs ? evs.filter((e) => e.event === name).length : null;

  const sourceOf = (e: StoredEvent) => e.campaign_source ?? 'unknown';
  const campaignOf = (e: StoredEvent) => e.campaign_campaign ?? 'none';

  const series: Record<string, Record<string, number>> = {};
  if (evs) {
    for (const e of evs) {
      const key = bucketKey(e.occurred_at, input.period);
      if (!key) continue;
      series[key] ??= {};
      series[key][e.event] = (series[key][e.event] ?? 0) + 1;
    }
  }
  if (input.revenue) {
    for (const c of input.revenue.confirmed) {
      const key = bucketKey(c.at, input.period);
      if (!key) continue;
      series[key] ??= {};
      series[key].confirmed_purchases = (series[key].confirmed_purchases ?? 0) + 1;
      series[key].revenue = Math.round(((series[key].revenue ?? 0) + c.amount) * 100) / 100;
    }
  }

  const pageViews = counts.page_view;
  const registrations = counts.registration_completed;
  const scans = counts.free_scan_completed;
  const checkouts = counts.checkout_initiated;
  const purchases = input.revenue ? input.revenue.confirmedCount : null;

  const conversion = {
    registration_per_page_view: ratio(registrations, pageViews),
    free_scan_per_registration: ratio(scans, registrations),
    checkout_per_free_scan: ratio(checkouts, scans),
    purchase_per_checkout: ratio(purchases, checkouts),
  };

  return {
    report: {
      from: input.from,
      to: input.to,
      period: input.period,
      generatedAt: input.generatedAt.toISOString(),
      latestEventAt: evs && evs.length ? evs.map((e) => e.occurred_at).sort().at(-1)! : null,
    },
    availability: {
      events: evs ? 'available' : 'unavailable',
      eventsUnavailableReason: evs ? null : input.eventsUnavailableReason ?? 'Event data could not be read.',
      revenue: input.revenue ? 'available' : 'unavailable',
      revenueUnavailableReason: input.revenue ? null : input.revenueUnavailableReason ?? 'Payment data could not be read.',
    },
    totals: {
      pageViews,
      registrations,
      freeScansCompleted: scans,
      checkoutInitiations: checkouts,
      confirmedPurchases: purchases,
      inquiries: {
        institutional: counts.institutional_inquiry_submitted,
        sponsorship: counts.sponsorship_inquiry_submitted,
      },
    },
    conversion,
    trafficBySource: evs ? countBy(evs.filter((e) => e.event === 'page_view').map(sourceOf)) : null,
    campaignPerformance: evs
      ? Object.entries(countBy(evs.filter((e) => e.event === 'page_view' && e.campaign_source).map(campaignOf))).map(([campaign, pageViews]) => ({ campaign, pageViews }))
      : null,
    pagesBy: evs ? countBy(evs.filter((e) => e.event === 'page_view').map((e) => e.page)) : null,
    deviceCategories: evs ? countBy(evs.filter((e) => e.event === 'page_view').map((e) => e.device)) : null,
    revenue: input.revenue
      ? {
          grossConfirmed: input.revenue.grossConfirmed,
          refunds: input.revenue.refunds,
          refundsReason: input.revenue.refundsReason,
          netCollected: input.revenue.netCollected,
          averageTransaction: input.revenue.averageTransaction,
          byPlan: input.revenue.byPlan,
          pendingWithinWindow: input.revenue.pendingWithinWindow,
          abandonedCheckouts: input.revenue.abandonedCheckouts,
          attributedRevenue: input.revenue.attributedRevenue,
          attributedRevenueReason: input.revenue.attributedRevenueReason,
          unattributedRevenue: input.revenue.unattributedRevenue,
        }
      : null,
    timeSeries: Object.keys(series)
      .sort()
      .map((period) => ({ period, ...series[period] })),
    limitations: LIMITATIONS,
  };
}

export type Summary = ReturnType<typeof buildSummary>;

/** CSV of aggregates only. Each row: section, key, value. No identities and no individual rows. */
export function summaryToCsv(summary: Summary): string {
  const rows: [string, string, string][] = [];
  rows.push(['report', 'from', summary.report.from], ['report', 'to', summary.report.to], ['report', 'period', summary.report.period]);
  rows.push(['report', 'generated_at', summary.report.generatedAt], ['report', 'latest_event_at', summary.report.latestEventAt ?? 'none']);
  for (const [k, v] of Object.entries(summary.totals)) {
    if (typeof v === 'object' && v !== null) for (const [k2, v2] of Object.entries(v)) rows.push(['totals', `${k}.${k2}`, v2 === null ? 'unavailable' : String(v2)]);
    else rows.push(['totals', k, v === null ? 'unavailable' : String(v)]);
  }
  for (const [k, v] of Object.entries(summary.conversion)) rows.push(['conversion', k, v.value === null ? `unavailable:${v.reason}` : `${v.value}%`]);
  if (summary.revenue) for (const [k, v] of Object.entries(summary.revenue)) if (typeof v !== 'object' || v === null) rows.push(['revenue', k, v === null ? 'unavailable' : String(v)]);
  for (const l of summary.limitations) rows.push(['limitation', 'note', l]);
  const esc = (s: string) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  return ['section,key,value', ...rows.map((r) => r.map(esc).join(','))].join('\n') + '\n';
}

export type { AnalyticsEvent };
