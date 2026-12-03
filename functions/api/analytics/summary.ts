/**
 * GET /api/analytics/summary - owner-only aggregate analytics.
 *   ?from=YYYY-MM-DD&to=YYYY-MM-DD (inclusive)  &period=day|week|month  &format=json|csv
 * Requires a verified administrator (requireAdmin). The range is capped at 400 days.
 * Returns aggregates only: no customer identity, no authentication identifier, no case information.
 * Refunds are reported as unavailable in this version (the audit store is not read here).
 */
import { requireAdmin, adminError, ADMIN_HEADERS, type AdminAuthEnv } from '../_admin-auth';
import { rest, type AdminStoreEnv } from '../_admin-store';
import { buildSummary, summaryToCsv, type StoredEvent } from '../../../shared/analytics/report';
import { deriveRevenue, type PaymentRow, type RevenueSummary } from '../../../shared/analytics/revenue';

export type AnalyticsSummaryEnv = AdminAuthEnv & AdminStoreEnv;

export const MAX_RANGE_DAYS = 400;
export const MAX_ROWS = 100000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

type Deps = {
  verify?: Parameters<typeof requireAdmin>[2];
  rest?: <T>(path: string) => Promise<T>;
  now?: () => Date;
};

function parseDay(value: string | null): Date | null {
  if (!value || !DATE.test(value)) return null;
  const t = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(t) ? new Date(t) : null;
}

export async function handleSummary(request: Request, env: AnalyticsSummaryEnv, deps: Deps = {}): Promise<Response> {
  const auth = await requireAdmin(request, env, deps.verify);
  if ('response' in auth) return auth.response;

  const url = new URL(request.url);
  const from = parseDay(url.searchParams.get('from'));
  const to = parseDay(url.searchParams.get('to'));
  const periodParam = url.searchParams.get('period') ?? 'day';
  const format = url.searchParams.get('format') ?? 'json';
  if (!from || !to || from > to) return adminError('INVALID_RANGE', 400, 'Give from and to as YYYY-MM-DD, with from on or before to.');
  if ((to.getTime() - from.getTime()) / 86400000 > MAX_RANGE_DAYS) return adminError('RANGE_TOO_LARGE', 400, `The range may not exceed ${MAX_RANGE_DAYS} days.`);
  if (!['day', 'week', 'month'].includes(periodParam)) return adminError('INVALID_PERIOD', 400, 'period must be day, week or month.');
  if (!['json', 'csv'].includes(format)) return adminError('INVALID_FORMAT', 400, 'format must be json or csv.');
  const period = periodParam as 'day' | 'week' | 'month';

  const endExclusive = new Date(to.getTime() + 86400000).toISOString();
  const startIso = from.toISOString();
  const get = deps.rest ?? (<T,>(path: string) => rest<T>(env, path));

  let events: StoredEvent[] | null = null;
  let eventsUnavailableReason: string | undefined;
  try {
    const rows = await get<StoredEvent[]>(
      `analytics_events?select=occurred_at,event,page,device,country,campaign_source,campaign_medium,campaign_campaign,campaign_content,campaign_term` +
        `&occurred_at=gte.${encodeURIComponent(startIso)}&occurred_at=lt.${encodeURIComponent(endExclusive)}&order=occurred_at.asc&limit=${MAX_ROWS + 1}`,
    );
    if (rows.length > MAX_ROWS) return adminError('RANGE_TOO_LARGE', 400, 'Too many events in this range. Narrow the dates.');
    events = rows;
  } catch {
    eventsUnavailableReason = 'Event data could not be read.';
  }

  let revenue: RevenueSummary | null = null;
  let revenueUnavailableReason: string | undefined;
  try {
    const rows = await get<PaymentRow[]>(
      `payments?select=reference_number,amount,plan,status,submitted_at,approved_at` +
        `&or=(and(approved_at.gte.${encodeURIComponent(startIso)},approved_at.lt.${encodeURIComponent(endExclusive)}),` +
        `and(status.eq.pending,submitted_at.gte.${encodeURIComponent(startIso)},submitted_at.lt.${encodeURIComponent(endExclusive)}))` +
        `&limit=${MAX_ROWS}`,
    );
    revenue = deriveRevenue({ rows, now: deps.now?.() ?? new Date(), refundedReferences: null });
  } catch {
    revenueUnavailableReason = 'Payment data could not be read.';
  }

  const summary = buildSummary({
    from: url.searchParams.get('from')!,
    to: url.searchParams.get('to')!,
    period,
    generatedAt: deps.now?.() ?? new Date(),
    events,
    eventsUnavailableReason,
    revenue,
    revenueUnavailableReason,
  });

  if (format === 'csv') {
    return new Response(summaryToCsv(summary), {
      status: 200,
      headers: { ...ADMIN_HEADERS, 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="cyfsa-analytics-${url.searchParams.get('from')}-to-${url.searchParams.get('to')}.csv"` },
    });
  }
  return new Response(JSON.stringify(summary), { status: 200, headers: { ...ADMIN_HEADERS, 'Content-Type': 'application/json; charset=utf-8' } });
}

export const onRequestGet = ({ request, env }: { request: Request; env: AnalyticsSummaryEnv }) => handleSummary(request, env);
