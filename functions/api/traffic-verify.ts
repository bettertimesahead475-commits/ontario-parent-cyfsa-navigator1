// Exchanges a verified Firebase session for a short-lived, non-identifying analytics proof.
// Only used after opt-in, on an allowlisted host. No identity, bearer token or proof is stored.
import { isTrafficNonce, type TrafficVerification } from '../../shared/trafficAnalytics';
import { adminEmails, DEFAULT_ADMIN_EMAILS, type AdminAuthEnv } from './_admin-auth';
import { verifyFirebaseRequest } from './_auth-check';
import { rateLimitRetryAfter } from './_rate-limit';
import {
  makeTrafficProof, sameOriginWrite, trafficConfigured, trafficHeaders, trafficPayload, transientTrafficRateKey, type TrafficEnv,
} from './_traffic-runtime';

type Env = TrafficEnv & AdminAuthEnv & { TRAFFIC_OWNER_EMAIL?: string };
type Context = { request: Request; env: Env };
const empty = (status: number) => new Response(null, { status, headers: trafficHeaders });

export async function verifyTrafficVisit({ request, env }: Context, verify = verifyFirebaseRequest): Promise<Response> {
  if (!trafficConfigured(env, new URL(request.url))) return empty(204);
  if (!sameOriginWrite(request)) return empty(403);
  const payload = await trafficPayload(request);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).length !== 1) return empty(400);
  const { visit } = payload as { visit?: unknown };
  if (!isTrafficNonce(visit)) return empty(400);
  const secret = env.TRAFFIC_HMAC_KEY!;
  const address = request.headers.get('cf-connecting-ip');
  if (address && rateLimitRetryAfter('trafficVerify', await transientTrafficRateKey(secret, address), { limit: 30, windowMs: 60_000 })) return empty(429);
  try {
    const identity = await verify(request, env);
    if (identity.status !== 'verified') return empty(identity.status === 'unavailable' ? 503 : 401);
    if (!identity.emailVerified || !identity.email) return empty(403);
    const email = identity.email.trim().toLowerCase();
    if (!email) return empty(403);
    const owner = (env.TRAFFIC_OWNER_EMAIL || DEFAULT_ADMIN_EMAILS[0]).trim().toLowerCase();
    const type: TrafficVerification = email === owner ? 'owner' : adminEmails(env).includes(email) ? 'internal-unverified' : 'verified-account';
    return Response.json(await makeTrafficProof(visit, type, secret), { headers: trafficHeaders });
  } catch { return empty(503); }
}

export const onRequestPost = (c: Context) => verifyTrafficVisit(c);
