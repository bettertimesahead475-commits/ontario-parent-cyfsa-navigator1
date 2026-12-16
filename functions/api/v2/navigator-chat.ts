/**
 * Cloudflare Pages Function - Navigator conversational assistant (feature-flagged, default OFF).
 *
 * POST /api/v2/navigator-chat  ->  text/event-stream of NavigatorEvent records.
 *
 * - 404 unless NAVIGATOR_CHAT_ENABLED is exactly "true". Existing routes, including /api/v2/legal-chat, are unchanged.
 * - Requires a verified Firebase ID token; the account comes from the token, never the body.
 * - Every paid provider call is authorized first (emergency stops, per-account and platform daily caps, fail-closed)
 *   and each turn has a worst-case cost ceiling (NAVIGATOR_MAX_TURN_COST_USD).
 * - Conversations are stored only when LEGAL_CHAT_STORE_CONFIRMED is "true"; otherwise the client sends recent
 *   history and nothing is written. Memory needs NAVIGATOR_MEMORY_STORE_CONFIRMED; case access needs
 *   NAVIGATOR_CASE_ACCESS_ENABLED. NAVIGATOR_SEMANTIC_MEMORY_ENABLED adds one fast-tier model call per turn to read memory
 *   (validated against the parent's words, inside the same turn budget). Without LEGAL_KB_DB no citation can verify, so all citations are removed.
 */
import { loadLegalKnowledgeBase } from './legal-chat';
import { supabaseObjectStore } from '../_case-documents';
import { rateLimitedResponse, rateLimitRetryAfter, rateLimitSubject } from '../_rate-limit';
import { verifyFirebaseRequest } from '../_auth-check';
import { createSupabaseCaseProvider } from '../../../shared/legal-intelligence/supabase-chat-adapters';
import { prepareNavigatorTurn, streamNavigatorTurn, type NavigatorDeps, type NavigatorEvent } from '../../../shared/navigator-ai/orchestrator';
import { createNavigatorStore, createSupabaseMemoryStore } from '../../../shared/navigator-ai/supabase-adapters';
import { modelFor } from '../../../shared/navigator-ai/providers';
import { routeCatalogFromEnv } from '../../../shared/navigator-ai/router';
import { parseMaxTurnCost, parseRateCard } from '../../../shared/navigator-ai/cost';
import { availableProviders, isNavigatorEnabled, json, navigatorAuthorizer, notFound, tryRest, verifiedUid, type NavigatorEnv } from './_navigator-env';

export const NAVIGATOR_CHAT_RATE_LIMIT = { limit: 20, windowMs: 60_000 };

export async function navigatorDeps(env: NavigatorEnv, uid: string, fetcher: typeof fetch): Promise<NavigatorDeps> {
  const kb = await loadLegalKnowledgeBase(env);
  const rest = tryRest(env, fetcher);
  let cases: NavigatorDeps['cases'];
  if (rest && env.NAVIGATOR_CASE_ACCESS_ENABLED === 'true') {
    try {
      cases = createSupabaseCaseProvider(rest, supabaseObjectStore(env, fetcher));
    } catch {
      cases = undefined;
    }
  }
  const keys = { anthropic: env.ANTHROPIC_API_KEY, openai: env.OPENAI_API_KEY, gemini: env.GEMINI_API_KEY };
  return {
    rows: kb?.rows ?? [],
    authorityCitations: kb?.authorityCitations ?? [],
    today: new Date().toISOString().slice(0, 10),
    cases,
    store: rest && env.LEGAL_CHAT_STORE_CONFIRMED === 'true' ? createNavigatorStore(rest) : undefined,
    memory: rest && env.LEGAL_CHAT_STORE_CONFIRMED === 'true' && env.NAVIGATOR_MEMORY_STORE_CONFIRMED === 'true' ? createSupabaseMemoryStore(rest) : undefined,
    semanticMemory: env.NAVIGATOR_SEMANTIC_MEMORY_ENABLED === 'true',
    catalog: routeCatalogFromEnv(env),
    availableProviders: availableProviders(env),
    modelFor: (spec) => modelFor(spec, keys, fetcher),
    authorizeModelCall: navigatorAuthorizer(env, uid, fetcher),
    rateCard: parseRateCard(env.NAVIGATOR_RATE_CARD),
    maxTurnCostUsd: parseMaxTurnCost(env.NAVIGATOR_MAX_TURN_COST_USD),
  };
}

export function sseResponse(run: (emit: (e: NavigatorEvent) => void) => Promise<void>, waitUntil?: (p: Promise<unknown>) => void): Response {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();
  const emit = (e: NavigatorEvent) => {
    writer.write(encoder.encode(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)).catch(() => undefined);
  };
  const work = run(emit)
    .catch((e) => {
      console.error('NAVIGATOR_TURN_FAILED', e instanceof Error ? e.name : 'unknown');
      emit({ type: 'error', code: 'INTERNAL_ERROR', message: 'Something went wrong. Please try again.', retryable: true });
    })
    .finally(() => writer.close().catch(() => undefined));
  waitUntil?.(work);
  return new Response(readable, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Accel-Buffering': 'no' },
  });
}

interface Ctx {
  request: Request;
  env: NavigatorEnv;
  waitUntil?: (p: Promise<unknown>) => void;
  deps?: { fetcher?: typeof fetch; authenticate?: typeof verifyFirebaseRequest; build?: typeof navigatorDeps };
}

export const onRequestPost = async ({ request, env, waitUntil, deps = {} }: Ctx): Promise<Response> => {
  if (!isNavigatorEnabled(env)) return notFound();
  const uid = await verifiedUid(request, env, deps.authenticate);
  if (uid instanceof Response) return uid;
  const retryAfter = rateLimitRetryAfter('navigatorChat', rateLimitSubject(request, uid), NAVIGATOR_CHAT_RATE_LIMIT);
  if (retryAfter > 0) return rateLimitedResponse(retryAfter);

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'INVALID_REQUEST', message: 'A JSON body is required.' }, 400);
  }
  const fields = body as { case_id?: unknown; case_documents?: unknown; case_consent?: unknown } | null;
  if (fields && (fields.case_id || (Array.isArray(fields.case_documents) && fields.case_documents.length)) && fields.case_consent !== true) {
    return json({ error: 'CASE_CONSENT_REQUIRED', message: 'Choose to share this case before sending case details to the AI.' }, 400);
  }
  const fetcher = deps.fetcher ?? fetch;
  const navigator = await (deps.build ?? navigatorDeps)(env, uid, fetcher);
  const prepared = await prepareNavigatorTurn({ uid }, body, navigator);
  if (prepared.ok === false) return json(prepared.body, prepared.status);
  return sseResponse((emit) => streamNavigatorTurn(prepared.turn, navigator, emit, request.signal), waitUntil);
};

export const onRequest = async (ctx: Ctx): Promise<Response> => {
  if (!isNavigatorEnabled(ctx.env)) return notFound();
  if (ctx.request.method === 'POST') return onRequestPost(ctx);
  return json({ error: 'METHOD_NOT_ALLOWED' }, 405, { Allow: 'POST' });
};
