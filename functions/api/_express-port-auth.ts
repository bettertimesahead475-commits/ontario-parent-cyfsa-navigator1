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
import { normalizeApiKey } from './_supabase-key';
import { resolveSupabaseTarget } from './_supabase-target';
import { isCaseAccessTier } from '../../api/services/tierTypes';
import { AnalyzerError, formatAnalyzerErrorResponse } from '../../api/services/analyzerErrors';

export const SESSION_REQUIRED_MESSAGE =
  'This feature requires an active paid plan. Activate your access code (or upgrade) on the Membership page.';
export const CASE_ACCESS_REQUIRED_MESSAGE =
  'CYFSA Case Access is required for this case platform feature. Your active subscription covers Document Analyzer access only.';
export const ACCESS_CHECK_UNAVAILABLE_MESSAGE =
  "We couldn't verify your analysis access right now. Your document is safe. Please retry in a moment.";

export type PortAuthEnv = SupabaseStagingConfig & {
  FIREBASE_PROJECT_ID?: string;
  FIREBASE_API_KEY?: string;
  APP_ENVIRONMENT?: string;
  PRODUCTION_SUPABASE_URL?: string;
  PRODUCTION_SUPABASE_SERVICE_ROLE_KEY?: string;
};

/**
 * The Supabase config for the environment this deployment targets (see _supabase-target.ts). Production never falls back
 * to staging credentials, and missing production values stay undefined, so the read fails closed.
 */
export function supabaseConfigFor(env: PortAuthEnv): SupabaseStagingConfig {
  const target = resolveSupabaseTarget(env);
  return { STAGING_SUPABASE_URL: target.url, STAGING_SUPABASE_SERVICE_ROLE_KEY: target.serviceRoleKey };
}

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

  const paid = await (deps.readPaidSession || readVerifiedPaidSession)(supabaseConfigFor(env), auth.uid, sessionId, fetcher);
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

/** Same error mapping as the Express handleAIError: the shared analyzer taxonomy, plus isRateLimit on rate limits. */
export function aiErrorResponse(error: unknown): Response {
  const formatted = formatAnalyzerErrorResponse(error);
  return Response.json(
    {
      code: formatted.code,
      error: formatted.error,
      retryable: formatted.retryable,
      ...(formatted.code === 'AI_RATE_LIMITED' ? { isRateLimit: true } : {}),
    },
    { status: formatted.statusCode, headers: noStore },
  );
}

export { AnalyzerError };

/**
 * Express allowFreeToolUse, ported. Order and outcomes match the Express function:
 *  1. A verified Firebase identity with a paid session bound to it is allowed (paid users never use the free table).
 *  2. No verified identity: 401 SIGN_IN_REQUIRED.
 *  3. Otherwise one free use per tool per email (or uid when there is no email). The insert is unique on (email, tool).
 *     A conflict falls through to the paid-session gate. A store error falls through when a session header is present
 *     and fails closed with 503 otherwise.
 */
export async function allowFreeToolUse(
  request: Request,
  env: PortAuthEnv,
  tool: 'extract-evidence',
  deps: PortAuthDeps & { consumeFreeUse?: (key: string, tool: string) => Promise<'granted' | 'used'> } = {},
): Promise<{ ok: true } | Response> {
  const fetcher = deps.fetcher || fetch;
  const auth = await (deps.authenticate || verifyFirebaseRequest)(request, env as never);
  if (auth.status === 'unavailable') {
    return errorResponse(503, { code: 'USAGE_SERVICE_TEMPORARILY_UNAVAILABLE', error: ACCESS_CHECK_UNAVAILABLE_MESSAGE, retryable: true });
  }
  const sessionId = extractSessionId(request.headers.get('x-ps-session'));
  if (auth.status === 'verified' && sessionId) {
    const paid = await (deps.readPaidSession || readVerifiedPaidSession)(supabaseConfigFor(env), auth.uid, sessionId, fetcher);
    if (paid.status === 'unavailable') {
      return errorResponse(503, { code: 'USAGE_SERVICE_TEMPORARILY_UNAVAILABLE', error: ACCESS_CHECK_UNAVAILABLE_MESSAGE, retryable: true });
    }
    if (paid.status === 'verified') return { ok: true };
  }
  if (auth.status !== 'verified') {
    return errorResponse(401, { error: 'Please sign in to use this tool.', code: 'SIGN_IN_REQUIRED' });
  }
  try {
    const key = (auth.email || auth.uid).toLowerCase().trim();
    const outcome = await (deps.consumeFreeUse || ((k: string, t: string) => consumeFreeToolUse(env, k, t, fetcher)))(key, tool);
    if (outcome === 'granted') return { ok: true };
  } catch {
    // Fail closed: with no session header there is nothing else to check. With one, the paid gate below decides.
    if (!sessionId) return errorResponse(503, { code: 'USAGE_SERVICE_TEMPORARILY_UNAVAILABLE', error: ACCESS_CHECK_UNAVAILABLE_MESSAGE, retryable: true });
  }
  const gated = await requirePortSession(request, env, {}, { ...deps, fetcher, authenticate: async () => auth });
  return isPortSessionError(gated) ? gated : { ok: true };
}

/**
 * Inserts the free use row. 'used' means the unique (email, tool) row already exists. Any other failure throws so the
 * caller fails closed. PostgREST reports a unique violation as 409 with code 23505.
 */
export async function consumeFreeToolUse(
  env: PortAuthEnv,
  email: string,
  tool: string,
  fetcher: typeof fetch = fetch,
): Promise<'granted' | 'used'> {
  const target = resolveSupabaseTarget(env);
  const key = target.serviceRoleKey ? normalizeApiKey(target.serviceRoleKey) : null;
  if (!target.url || !key) throw new Error('free tool store not configured');
  const res = await fetcher(new URL('/rest/v1/free_tool_usage', target.url).toString(), {
    method: 'POST',
    headers: { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
    body: JSON.stringify({ email, tool }),
    // Workers reject redirect:'error'; manual never follows redirects and non-2xx fails closed below.
    redirect: 'manual',
    signal: AbortSignal.timeout(8000),
  });
  if (res.ok) return 'granted';
  if (res.status === 409) return 'used';
  throw new Error('free tool store unavailable');
}
