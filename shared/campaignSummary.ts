// ---------------------------------------------------------------------------
// campaignSummary.ts — aggregates the campaign_events table for the admin dashboard.
//
// Only counts and campaign-level labels are read. Visits are page_view events. The
// system has no visitor identifiers, so "visits" is a pageview count, not unique people.
// Purchase value here is what the client reported; verified revenue comes from the
// payment ledger (/api/admin/revenue) and is never derived from analytics.
// ---------------------------------------------------------------------------

export const SUMMARY_MAX_DAYS = 366;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export interface SummaryRange { start: string; end: string }

/** Validates YYYY-MM-DD bounds and returns half-open [start, end) ISO timestamps. Defaults to the last 30 days. */
export function resolveSummaryRange(startDate: string | null | undefined, endDate: string | null | undefined, now: Date = new Date()): SummaryRange | null {
  const endDay = endDate ?? now.toISOString().slice(0, 10);
  const startDay = startDate ?? new Date(now.getTime() - 29 * 86_400_000).toISOString().slice(0, 10);
  if (!ISO_DATE.test(startDay) || !ISO_DATE.test(endDay)) return null;
  const start = Date.parse(`${startDay}T00:00:00.000Z`);
  const endExclusive = Date.parse(`${endDay}T00:00:00.000Z`) + 86_400_000;
  if (!Number.isFinite(start) || !Number.isFinite(endExclusive) || endExclusive <= start) return null;
  if ((endExclusive - start) / 86_400_000 > SUMMARY_MAX_DAYS) return null;
  return { start: new Date(start).toISOString(), end: new Date(endExclusive).toISOString() };
}

export interface SqlStatement { name: string; sql: string; params: string[] }

/** The three read-only statements behind the summary. All parameters are bound, never interpolated. */
export function campaignSummaryStatements(range: SummaryRange): SqlStatement[] {
  const window = 'WHERE occurred_at >= ? AND occurred_at < ?';
  const params = [range.start, range.end];
  return [
    { name: 'byEvent', sql: `SELECT event, COUNT(*) AS n, COALESCE(SUM(value_cents), 0) AS value_cents FROM campaign_events ${window} GROUP BY event`, params },
    { name: 'byCampaign', sql: `SELECT utm_source, utm_campaign, event, COUNT(*) AS n FROM campaign_events ${window} GROUP BY utm_source, utm_campaign, event`, params },
    { name: 'byTier', sql: `SELECT COALESCE(tier, '') AS tier, COUNT(*) AS n FROM campaign_events ${window} AND event = 'analysis_completed' GROUP BY COALESCE(tier, '')`, params },
  ];
}

export interface CampaignSummary {
  range: SummaryRange;
  visits: number;
  registrations: number;
  analyses: { total: number; succeeded: number; failed: number; free: number; paid: number; unknownTier: number; successRate: number | null };
  purchases: { count: number; reportedValueCents: number };
  conversion: { registrationsPerVisit: number | null; analysesPerVisit: number | null; purchasesPerVisit: number | null };
  campaigns: Array<{ source: string; campaign: string; visits: number; registrations: number; analyses: number; purchases: number }>;
  notes: string[];
}

type Row = Record<string, unknown>;
const num = (v: unknown) => (typeof v === 'number' ? v : Number(v) || 0);
const ratio = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 10_000) / 10_000 : null);

/** Builds the summary from the three statement results. Pure, so it is tested without a database. */
export function buildCampaignSummary(range: SummaryRange, results: { byEvent: Row[]; byCampaign: Row[]; byTier: Row[] }): CampaignSummary {
  const count = (event: string) => results.byEvent.filter((r) => r.event === event).reduce((s, r) => s + num(r.n), 0);
  const visits = count('page_view');
  const registrations = count('signup_completed');
  const analysesTotal = count('analysis_completed');
  const analysesFailed = count('analysis_failed');
  const attempts = analysesTotal + analysesFailed;
  const tierCount = (tier: string) => results.byTier.filter((r) => r.tier === tier).reduce((s, r) => s + num(r.n), 0);
  const free = tierCount('free');
  const paid = tierCount('paid');
  const purchases = count('purchase_completed');
  const reportedValueCents = results.byEvent.filter((r) => r.event === 'purchase_completed').reduce((s, r) => s + num(r.value_cents), 0);

  const campaignMap = new Map<string, { source: string; campaign: string; visits: number; registrations: number; analyses: number; purchases: number }>();
  for (const row of results.byCampaign) {
    const source = String(row.utm_source || '(direct)');
    const campaign = String(row.utm_campaign || '(none)');
    const key = `${source}\u0000${campaign}`;
    const entry = campaignMap.get(key) ?? { source, campaign, visits: 0, registrations: 0, analyses: 0, purchases: 0 };
    const n = num(row.n);
    if (row.event === 'page_view') entry.visits += n;
    if (row.event === 'signup_completed') entry.registrations += n;
    if (row.event === 'analysis_completed') entry.analyses += n;
    if (row.event === 'purchase_completed') entry.purchases += n;
    campaignMap.set(key, entry);
  }

  return {
    range,
    visits,
    registrations,
    analyses: {
      total: analysesTotal, succeeded: analysesTotal, failed: analysesFailed,
      free, paid, unknownTier: Math.max(0, analysesTotal - free - paid),
      successRate: ratio(analysesTotal, attempts),
    },
    purchases: { count: purchases, reportedValueCents },
    conversion: {
      registrationsPerVisit: ratio(registrations, visits),
      analysesPerVisit: ratio(analysesTotal, visits),
      purchasesPerVisit: ratio(purchases, visits),
    },
    campaigns: [...campaignMap.values()].sort((a, b) => b.visits - a.visits || a.source.localeCompare(b.source)),
    notes: [
      'Visits are pageviews, not unique people: no visitor identifiers are stored.',
      'Purchase value is the client-reported amount. Verified revenue comes from the payment ledger.',
      'Admin, internal, development, staging, monitoring and bot traffic is excluded at collection.',
    ],
  };
}

export interface D1LikeDatabase {
  prepare(sql: string): { bind(...values: unknown[]): { all(): Promise<{ results: Row[] }> } };
}

/** Runs the statements on a D1-compatible database and returns the summary. */
export async function loadCampaignSummary(db: D1LikeDatabase, range: SummaryRange): Promise<CampaignSummary> {
  const statements = campaignSummaryStatements(range);
  const [byEvent, byCampaign, byTier] = await Promise.all(
    statements.map((s) => db.prepare(s.sql).bind(...s.params).all().then((r) => r.results ?? [])),
  );
  return buildCampaignSummary(range, { byEvent, byCampaign, byTier });
}
