/**
 * POST /api/trust-interac-confirm  { referenceNumber }
 * Customer confirms they sent the e-Transfer. Behind TRUST_INTERAC_ENABLED (default off). See _trust-interac.ts.
 */
import { verifyFirebaseRequest } from './_auth-check';
import { RATE_LIMITS, rateLimitRetryAfter, rateLimitSubject, rateLimitedResponse } from './_rate-limit';
import { confirmTrustPayment, type TrustEnv } from './_trust-interac';

const HEADERS = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };

export const onRequestPost = async ({ request, env }: { request: Request; env: TrustEnv & { FIREBASE_PROJECT_ID?: string } }): Promise<Response> => {
  if (env.TRUST_INTERAC_ENABLED !== 'true') return Response.json({ error: 'Not found.', code: 'NOT_FOUND' }, { status: 404, headers: HEADERS });
  const body = (await request.json().catch(() => ({}))) as { referenceNumber?: unknown };
  const referenceNumber = typeof body?.referenceNumber === 'string' ? body.referenceNumber : '';
  const identity = await verifyFirebaseRequest(request, env);
  if (identity.status !== 'verified' || !identity.uid) return Response.json({ error: 'Sign in to confirm your payment.', code: 'SIGN_IN_REQUIRED' }, { status: 401, headers: HEADERS });
  const retryAfter = rateLimitRetryAfter('trustInteracConfirm', rateLimitSubject(request, identity.uid), RATE_LIMITS.trustInteracConfirm);
  if (retryAfter) return rateLimitedResponse(retryAfter);
  const email = identity.emailVerified ? identity.email?.trim().toLowerCase() : '';
  if (!email) return Response.json({ error: 'Verify your email address first.', code: 'EMAIL_NOT_VERIFIED' }, { status: 403, headers: HEADERS });
  const result = await confirmTrustPayment(env, { uid: identity.uid, email, reference: referenceNumber });
  return Response.json(result.body, { status: result.status, headers: HEADERS });
};
