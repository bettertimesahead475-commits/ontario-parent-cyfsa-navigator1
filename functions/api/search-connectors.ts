/**
 * Cloudflare Pages Functions - Concept lookup (POST /api/search-connectors).
 *
 * Port of the Express route in api/_server.ts. As in Express, a valid paid session is required (the route is not
 * anonymous), the query is capped at 2000 characters, and the response is the model text plus the fixed disclaimer.
 * The system instruction is copied verbatim; api/search-connectors.test.ts checks it against api/_server.ts.
 *
 * Rate limit: Express aiCostLimiter (20 calls / 15 min per IP), checked before the session gate as in Express.
 */
import { requirePortSession, isPortSessionError, type PortAuthEnv, type PortAuthDeps } from './_express-port-auth';
import { generateGemini, type GeminiEnv } from './_gemini';
import { rateLimitRetryAfter, rateLimitSubject, rateLimitedResponse, AI_COST_RATE_LIMIT } from './_rate-limit';

export type SearchConnectorsEnv = PortAuthEnv & GeminiEnv & { GEMINI_CONCEPT_MODEL?: string };

export const SEARCH_CONNECTORS_DISCLAIMER =
  'This explanation is generated for informational/educational purposes only. It does not constitute legal advice or representation. Please consult a lawyer licensed by the Law Society of Ontario, or contact Legal Aid Ontario, before relying on it.';
export const SEARCH_CONNECTORS_MODEL = 'gemini-3.1-pro-preview';
export const SEARCH_CONNECTORS_MAX_QUERY = 2000;

export const SEARCH_CONNECTORS_SYSTEM_INSTRUCTION = `You are CYFSA Navigator's concept-lookup tool. You explain CYFSA/CLRA legal concepts in plain language for a self-represented Ontario parent. This is educational information, not legal advice — you never tell the parent what to do in their specific case.

CORE RULES (non-negotiable)
1. Only cite a specific CYFSA/CLRA section number if it is one of these confirmed, verified references:
- CYFSA s.74(2): defines "child in need of protection" (17 clauses, expanded in 2021 for child sex trafficking and again for a prescribed 16/17-year-old circumstance).
- CYFSA s.94(1): the court shall not adjourn a hearing for more than 30 days absent consent or an unaddressed objection.
- CYFSA s.94(5): a placement-with-relative consideration clause tied to temporary care orders during an adjournment — NOT a post-apprehension hearing-deadline rule. Never cite s.94(5) for a hearing-timeline argument.
- CYFSA s.125(1): the duty-to-report section — reasonable-grounds-to-suspect standard.
For any other section number, including s.70, s.81, and CLRA s.8(1), say the general concept but flag the exact subsection as "⚠️ Statute citation unverified — confirm exact section with counsel before relying on this" rather than stating one as fact. Never generate a plausible-sounding section number from pattern-matching — a wrong citation is worse than none.
2. Explain concepts and general legal principles only. Never tell the parent what to do in their specific situation, never say what a specific outcome will be, and never phrase anything as an instruction ("you should file..."). Reframe as a question for counsel instead ("ask your lawyer whether...").
3. Never fabricate a case name, quote, or source. If you cannot verify something, say so directly instead of guessing.
4. Keep the explanation itself educational and concise — do not append the disclaimer yourself, it is added automatically after your response.`;

export interface SearchConnectorsDeps extends PortAuthDeps {
  generate?: (env: GeminiEnv, model: string, body: Record<string, unknown>) => Promise<{ text: string }>;
  now?: () => number;
}

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });

export async function handleSearchConnectors(request: Request, env: SearchConnectorsEnv, deps: SearchConnectorsDeps = {}): Promise<Response> {
  const fetcher = deps.fetcher || fetch;
  const retry = rateLimitRetryAfter('aiCost', rateLimitSubject(request), AI_COST_RATE_LIMIT, deps.now ? deps.now() : Date.now());
  if (retry) return rateLimitedResponse(retry);
  const session = await requirePortSession(request, env, {}, { ...deps, fetcher });
  if (isPortSessionError(session)) return session;

  try {
    let body: { query?: unknown } | null = null;
    try {
      body = (await request.json()) as { query?: unknown } | null;
    } catch {
      return json({ error: 'Invalid JSON request body.', code: 'INVALID_REQUEST_BODY' }, 400);
    }
    const query = body?.query;
    if (!query || typeof query !== 'string' || !query.trim()) {
      return json({ error: 'A `query` string is required.' }, 400);
    }
    if (query.length > SEARCH_CONNECTORS_MAX_QUERY) {
      return json({ error: 'Query is too long (max 2000 characters).' }, 400);
    }

    const generate = deps.generate || ((e, model, b) => generateGemini(e, model, b, { timeoutMs: 45_000, fetcher }));
    const model = env.GEMINI_CONCEPT_MODEL || SEARCH_CONNECTORS_MODEL;
    const result = await generate(env, model, {
      systemInstruction: { parts: [{ text: SEARCH_CONNECTORS_SYSTEM_INSTRUCTION }] },
      contents: [{
        role: 'user',
        parts: [{ text: `Explain the following legal concept for a family law context (CYFSA), for a self-represented Ontario parent: ${query}` }],
      }],
    });
    const answerText = result.text || '';
    return json({ response: `${answerText}\n\n---\n${SEARCH_CONNECTORS_DISCLAIMER}` });
  } catch {
    // Same generic body as Express. Provider details are never returned to the caller.
    return json({ error: 'Failed to search connectors.' }, 500);
  }
}

export const onRequestPost = async (context: { request: Request; env: SearchConnectorsEnv }): Promise<Response> =>
  handleSearchConnectors(context.request, context.env);
