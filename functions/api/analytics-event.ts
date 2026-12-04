/**
 * POST /api/analytics-event — first-party, campaign-level analytics intake.
 *
 * Accepts only the allowlisted schema in shared/campaignAnalytics.ts. Any unknown
 * key, free-text value, PII-shaped string or out-of-range number is rejected with
 * 400 and nothing is stored. Accepted events are written to a Workers Analytics
 * Engine dataset bound as CAMPAIGN_ANALYTICS (no personal data, no cookies, no
 * IP or user identifiers are stored). If the binding is absent the endpoint is a
 * no-op that still returns 204, so it is safe to ship before the dataset exists.
 */
import {
  MAX_PAYLOAD_BYTES,
  sanitizeAnalyticsEvent,
  toStorageRecord,
} from '../../shared/campaignAnalytics';

export interface AnalyticsEnv {
  CAMPAIGN_ANALYTICS?: { writeDataPoint: (point: { blobs?: string[]; doubles?: number[]; indexes?: string[] }) => void };
  /** Explicit opt-in; only production on the canonical domain may record customer events. */
  ANALYTICS_ENABLED?: string;
  APP_ENVIRONMENT?: string;
}

const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };

function reject(status: number, error: string): Response {
  return new Response(JSON.stringify({ error }), { status, headers: JSON_HEADERS });
}

export const onRequestPost = async ({ request, env }: { request: Request; env: AnalyticsEnv }): Promise<Response> => {
  if (env.ANALYTICS_ENABLED !== 'true' || env.APP_ENVIRONMENT !== 'production' || new URL(request.url).hostname !== 'cyfsanavigator.com') return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });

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

  try {
    env.CAMPAIGN_ANALYTICS?.writeDataPoint(toStorageRecord(event));
  } catch {
    // Analytics must never break a user flow; a failed write is simply dropped.
  }
  return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
};
