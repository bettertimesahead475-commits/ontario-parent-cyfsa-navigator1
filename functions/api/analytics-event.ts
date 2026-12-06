/**
 * POST /api/analytics-event — first-party, campaign-level analytics intake.
 *
 * Accepts only the allowlisted schema in shared/campaignAnalytics.ts. Any unknown
 * key, free-text value, PII-shaped string or out-of-range number is rejected with
 * 400 and nothing is stored. Accepted events from customer browsers are inserted into the
 * D1 table campaign_events through the CAMPAIGN_DB binding (no personal data, no cookies,
 * no IP or user identifiers). Automated, monitoring and tool traffic is accepted and dropped.
 * If the binding is absent the endpoint is a no-op that still returns 204, so it is safe to
 * ship before the database is provisioned.
 */
import {
  MAX_PAYLOAD_BYTES,
  isAutomatedUserAgent,
  sanitizeAnalyticsEvent,
  toInsertParams,
} from '../../shared/campaignAnalytics';

export const INSERT_SQL = 'INSERT INTO campaign_events (event, path, tier, utm_source, utm_medium, utm_campaign, utm_content, value_cents) VALUES (?, ?, ?, ?, ?, ?, ?, ?)';

export interface AnalyticsEnv {
  /** Explicit opt-in; only production on the canonical domain may record customer events. */
  APP_ENVIRONMENT?: string;
  /**
   * Analytics-only production opt-in. Deliberately NOT APP_ENVIRONMENT: APP_ENVIRONMENT=production also switches the
   * Supabase target (_supabase-target.ts) to PRODUCTION_SUPABASE_*, which is the unused qboids project, while the live
   * database is the STAGING_SUPABASE_* project (nxfhvebzzobegubefcda). Enabling analytics must never move the database.
   */
  ANALYTICS_SCOPE?: string;
  /** Cloudflare D1 database holding campaign_events (see d1/analytics/0001_campaign_events.sql). */
  CAMPAIGN_DB?: { prepare: (sql: string) => { bind: (...values: unknown[]) => { run: () => Promise<unknown> } } };
  /** Set to "false" to switch intake off without a redeploy of other code. */
  ANALYTICS_ENABLED?: string;
}

const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };

function reject(status: number, error: string): Response {
  return new Response(JSON.stringify({ error }), { status, headers: JSON_HEADERS });
}

export const onRequestPost = async ({ request, env }: { request: Request; env: AnalyticsEnv }): Promise<Response> => {
  // Customer-only: intake records only when explicitly enabled on production for the canonical host (PR #241 gate).
  if (env.ANALYTICS_ENABLED !== 'true' || env.ANALYTICS_SCOPE !== 'production' || env.APP_ENVIRONMENT === 'staging' || new URL(request.url).hostname !== 'cyfsanavigator.com') return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });

  const contentType = request.headers.get('content-type') || '';
  if (!contentType.toLowerCase().startsWith('application/json') && !contentType.toLowerCase().startsWith('text/plain')) {
    return reject(415, 'Unsupported content type.');
  }

  const declared = Number(request.headers.get('content-length') || 0);
  if (declared > MAX_PAYLOAD_BYTES) return reject(413, 'Payload too large.');

  let text: string;
  try {
    text = await request.text();
  } catch {
    return reject(400, 'Unreadable body.');
  }
  if (text.length > MAX_PAYLOAD_BYTES) return reject(413, 'Payload too large.');

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return reject(400, 'Invalid JSON.');
  }

  const event = sanitizeAnalyticsEvent(parsed);
  if (!event) return reject(400, 'Event rejected by schema.');

  // Crawlers, uptime checks, headless browsers and tools are not customer traffic: accept and drop.
  if (isAutomatedUserAgent(request.headers.get('user-agent'))) return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });

  try {
    await env.CAMPAIGN_DB?.prepare(INSERT_SQL).bind(...toInsertParams(event)).run();
  } catch {
    // Analytics must never break a user flow; a failed write is simply dropped.
  }
  return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
};
