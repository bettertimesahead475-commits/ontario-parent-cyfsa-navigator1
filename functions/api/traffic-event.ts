import { isAutomatedUserAgent } from '../../shared/campaignAnalytics';
import { classifyTraffic, sanitizeTrafficSample, TRAFFIC_CLASSES } from '../../shared/trafficAnalytics';
import { sameOriginWrite, trafficConfigured, trafficHeaders, trafficKeys, trafficPayload, verifiedTrafficMode, transientTrafficRateKey, checkTrafficProof, type TrafficEnv } from './_traffic-runtime';

import { rateLimitRetryAfter } from './_rate-limit';

const UPSERT = `INSERT INTO public_traffic_views
(view_key, visit_key, page, source, campaign, active_ms, class_rank) VALUES (?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(view_key) DO UPDATE SET active_ms = MAX(active_ms, excluded.active_ms),
  class_rank = MAX(class_rank, excluded.class_rank)
WHERE visit_key = excluded.visit_key AND page = excluded.page AND source = excluded.source AND campaign = excluded.campaign
AND (active_ms < excluded.active_ms OR class_rank < excluded.class_rank)`;
const ack = () => new Response(null, { status: 204, headers: trafficHeaders });

export async function onRequestPost({ request, env }: { request: Request; env: TrafficEnv }): Promise<Response> {
  if (!trafficConfigured(env, new URL(request.url))) return ack();
  if (!sameOriginWrite(request)) return new Response(null, { status: 403, headers: trafficHeaders });
  const s = sanitizeTrafficSample(await trafficPayload(request));
  if (!s) return new Response(null, { status: 400, headers: trafficHeaders });
  try {
    const secret = env.TRAFFIC_HMAC_KEY!;
    // Per-isolate burst safety only; the digest is transient and is never written to analytics.
    // A managed edge request cap is still part of production rollout, not inferred from this guard.
    const client = request.headers.get('cf-connecting-ip');
    if (client) {
      const retry = rateLimitRetryAfter('publicTraffic', await transientTrafficRateKey(secret, client), { limit: 90, windowMs: 60_000 });
      if (retry) return new Response(null, { status: 429, headers: { ...trafficHeaders, 'Retry-After': String(retry) } });
    }
    const [visit, view] = await trafficKeys(secret, s.visit, s.view);
    const mode = await verifiedTrafficMode(request, secret);
    const verification = mode ? undefined : await checkTrafficProof(s.verification, s.visit, secret);
    const ua = request.headers.get('user-agent');
    const bot = (request as Request & { cf?: { botManagement?: { verifiedBot?: boolean; score?: number } } }).cf?.botManagement;
    const bucket = classifyTraffic(s, { mode, verification, userAgent: ua, automatedUA: isAutomatedUserAgent(ua), bot });
    await env.TRAFFIC_DB!.prepare(UPSERT).bind(view, visit, s.page, s.source, s.campaign, s.activeMs, TRAFFIC_CLASSES.indexOf(bucket)).run();
  } catch {
    // Do not log page samples, identifiers, or request headers. The admin probe can distinguish unavailable storage.
  }
  return ack();
}
