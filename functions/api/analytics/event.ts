/**
 * POST /api/analytics/event - privacy-first analytics ingest. Non-blocking by design:
 * - Always answers 204 with no body, whatever happens, so a client can never learn about or be blocked by analytics.
 * - Stores nothing unless ANALYTICS_ENABLED is exactly "true" (default off).
 * - Validates the body strictly (shared/analytics/events.ts). An unknown field, event or invalid value is dropped.
 * - Stores no IP address, cookie, user id or path. Country comes from the edge header, at country level only.
 */
import { validateEvent } from '../../../shared/analytics/events';
import { rest, type AdminStoreEnv } from '../_admin-store';

export type AnalyticsIngestEnv = AdminStoreEnv & { ANALYTICS_ENABLED?: string };

const MAX_BODY_BYTES = 2048;
const NO_CONTENT = { status: 204, headers: { 'Cache-Control': 'no-store' } } as const;

export type InsertRow = Record<string, string | null>;

export async function handleEvent(
  request: Request,
  env: AnalyticsIngestEnv,
  deps: { insert?: (row: InsertRow) => Promise<unknown> } = {},
): Promise<Response> {
  try {
    if (env.ANALYTICS_ENABLED !== 'true') return new Response(null, NO_CONTENT);
    if (request.method !== 'POST') return new Response(null, NO_CONTENT);
    const text = await request.text();
    if (text.length > MAX_BODY_BYTES) return new Response(null, NO_CONTENT);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return new Response(null, NO_CONTENT);
    }
    const checked = validateEvent(body, request.headers.get('cf-ipcountry'));
    if (!checked.ok) return new Response(null, NO_CONTENT);
    const e = checked.event;
    const row: InsertRow = {
      event: e.event,
      page: e.page,
      device: e.device,
      country: e.country,
      campaign_source: e.campaign.source,
      campaign_medium: e.campaign.medium,
      campaign_campaign: e.campaign.campaign,
      campaign_content: e.campaign.content,
      campaign_term: e.campaign.term,
    };
    const insert = deps.insert ?? ((r: InsertRow) => rest(env, 'analytics_events', { method: 'POST', body: r, prefer: 'return=minimal' }));
    await insert(row);
  } catch {
    // Analytics failures are swallowed by design. The customer's request is never affected.
  }
  return new Response(null, NO_CONTENT);
}

export const onRequestPost = ({ request, env }: { request: Request; env: AnalyticsIngestEnv }) => handleEvent(request, env);
