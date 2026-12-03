/**
 * Session gate for Pages ports of Express routes that were previously guarded by api/_server.ts requireSession /
 * requireCaseAccess. The Express gate verified a Firebase ID token, an x-ps-session identity, and the paid session row,
 * then checked the tier. This gate keeps the same order, status codes, error codes and messages, and uses the
 * Pages session adapter that the already-ported routes use (extractSessionId + readVerifiedPaidSession).
 *
 * Deliberate difference: the Pages session adapter reads the session row by id and Firebase uid. Express additionally
 * verified an HMAC signature on the session token. extractSessionId does not verify that signature, but the row lookup
 * is bound to the verified uid and must return an active row, so a forged token cannot pass.
 */
import { verifyFirebaseRequest } from './_auth-check';
import { readVerifiedPaidSession, type SupabaseStagingConfig } from './_supabase-paid-session';
import { extractSessionId } from './analyze';
import { isCaseAccessTier } from '../../api/services/tierTypes';

export const SESSION_REQUIRED_MESSAGE =
  'This feature requires an active paid plan. Activate your access code (or upgrade) on the Membership page.';
export const CASE_ACCESS_REQUIRED_MESSAGE =
  'CYFSA Case Access is required for this case platform feature. Your active subscription covers Document Analyzer access only.';
export const ACCESS_CHECK_UNAVAILABLE_MESSAGE =
  "We couldn't verify your analysis access right now. Your document is safe. Please retry in a moment.";

export type PortAuthEnv = SupabaseStagingConfig & {
  FIREBASE_PROJECT_ID?: string;
  FIREBASE_API_KEY?: string;
};

export type VerifiedPortSession = { uid: string; email: string | null; tier: string; sessionId: string };

export type PortAuthDeps = {
  fetcher?: typeof fetch;
  authenticate?: typeof verifyFirebaseRequest;
  readPaidSession?: typeof readVerifiedPaidSession;
};

const noStore = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
const errorResponse = (status: number, body: Record<string, unknown>) =>
  Response.json(body, { status, headers: noStore });

/**
 * Returns the verified session, or a Response that the caller must return unchanged.
 * requireCaseAccess: when caseAccess is true the tier must be a case-access tier (Express requireCaseAccess).
 */
export async function requirePortSession(
  request: Request,
  env: PortAuthEnv,
  { caseAccess = false }: { caseAccess?: boolean } = {},
  deps: PortAuthDeps = {},
): Promise<VerifiedPortSession | Response> {
  const fetcher = deps.fetcher || fetch;
  const auth = await (deps.authenticate || verifyFirebaseRequest)(request, env as never);
  if (auth.status === 'unavailable') {
    return errorResponse(503, {
      code: 'USAGE_SERVICE_TEMPORARILY_UNAVAILABLE',
      error: ACCESS_CHECK_UNAVAILABLE_MESSAGE,
      retryable: true,
    });
  }
  if (auth.status !== 'verified') {
    return errorResponse(401, { error: 'Please sign in to continue.', code: 'SIGN_IN_REQUIRED' });
  }

  const sessionId = extractSessionId(request.headers.get('x-ps-session'));
  if (!sessionId) {
    return errorResponse(402, { error: SESSION_REQUIRED_MESSAGE, code: 'SESSION_REQUIRED' });
  }

  const paid = await (deps.readPaidSession || readVerifiedPaidSession)(env, auth.uid, sessionId, fetcher);
  if (paid.status === 'unavailable') {
    return errorResponse(503, {
      code: 'USAGE_SERVICE_TEMPORARILY_UNAVAILABLE',
      error: ACCESS_CHECK_UNAVAILABLE_MESSAGE,
      retryable: true,
    });
  }
  if (paid.status !== 'verified') {
    return errorResponse(402, { error: SESSION_REQUIRED_MESSAGE, code: 'SESSION_REQUIRED' });
  }

  const tier = paid.session.tier;
  if (caseAccess && !isCaseAccessTier(tier)) {
    return errorResponse(403, {
      error: CASE_ACCESS_REQUIRED_MESSAGE,
      code: 'CASE_ACCESS_REQUIRED',
      currentTier: tier,
    });
  }
  return { uid: auth.uid, email: auth.email ?? null, tier, sessionId };
}

export const isPortSessionError = (value: VerifiedPortSession | Response): value is Response => value instanceof Response;
