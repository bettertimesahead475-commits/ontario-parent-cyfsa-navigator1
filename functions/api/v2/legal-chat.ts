/**
 * Cloudflare Pages Functions - Legal chat (feature-flagged, default OFF).
 *
 * POST /api/v2/legal-chat
 *
 * - Returns 404 unless LEGAL_CHAT_ENABLED is exactly "true". The existing chatbot is unaffected.
 * - Requires a verified Firebase ID token. The account is taken from the token, never from the body.
 * - Persistence and case access are wired in legalChatDeps(), behind LEGAL_CHAT_STORE_CONFIRMED === "true"
 *   and a knowledge base loaded from the LEGAL_KB_DB D1 binding. Until both pass, the route answers 503 and writes nothing.
 *   Do not set LEGAL_CHAT_STORE_CONFIRMED until the chatbot migration is applied to a verified staging database,
 *   and do not bind LEGAL_KB_DB until the D1 schema (d1/legal-kb/0001_init.sql) is applied to that same database.
 */
import { verifyFirebaseRequest } from '../_auth-check';
import { handleLegalChat, isLegalChatEnabled, type LegalChatDeps } from '../../../shared/legal-intelligence/chat-service';
import { loadKnowledgeBaseFromD1, type D1Like, type KnowledgeBase } from '../../../shared/legal-intelligence/d1-kb';
import { createSupabaseCaseProvider, createSupabaseChatbotStore, isInvitedMatterReviewer } from '../../../shared/legal-intelligence/supabase-chat-adapters';
import { legalModelFromGenerate, type AnalyzerGenerateLike, type LegalModel } from '../../../shared/legal-intelligence/llm-port';
import { ANALYZER_MODELS } from '../../../api/services/analyzerModels';
import { createRest, type CaseEnv } from '../_parent-cases';
import { supabaseObjectStore } from '../_case-documents';
import { createCloudflareGenerateFn, type ModelAdapterEnv } from '../_analyzer-model-adapter';
import { authorizeLegalModelCall, guardLegalModel, type CapCounter, type LegalChatBudgetEnv } from '../../../shared/legal-intelligence/chat-budget';
import { takeCapUnit } from '../_free-trial';
import { createStagingCreditRpc } from '../_staging-credit-rpc';

import { generalReviewedSectionIds, verifyGeneralReviewedCorpus } from '../../../shared/legal-intelligence/general-reviewed-corpus';
export { REVIEWED_CORPUS_VERSION, EXPANDED_REVIEWED_CORPUS_VERSION } from '../../../shared/legal-intelligence/general-reviewed-corpus';

const DEFAULT_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

interface Env extends CaseEnv, ModelAdapterEnv, LegalChatBudgetEnv {
  LEGAL_CHAT_ENABLED?: string;
  /** Set to "true" to add the model narrative. Off by default; costs money when on. */
  LEGAL_CHAT_LLM_ENABLED?: string;
  /** Set to "true" only after Chris confirms the Supabase target is staging and the chatbot tables are applied there. */
  LEGAL_CHAT_STORE_CONFIRMED?: string;
  /** D1 binding holding the legal knowledge base (d1/legal-kb/0001_init.sql). Not bound on staging yet. */
  LEGAL_KB_DB?: D1Like;
  /** Turns on the reviewed starter corpus. Unknown versions fail closed. */
  LEGAL_CHAT_VERIFIED_CORPUS_VERSION?: string;
}

/**
 * Pins the legal assistant to the analyzer's approved quick model. The analyzer's generate function rejects a
 * call with no model, so an unpinned call would fail on every chat turn.
 */
export function legalModelForAnalyzer(generate: AnalyzerGenerateLike): LegalModel {
  return legalModelFromGenerate((params) => generate(params, ANALYZER_MODELS.QUICK));
}

/**
 * Loads the knowledge base from the LEGAL_KB_DB binding. Returns null when the binding is missing, the
 * database is unreachable, or it holds no sections, so the route stays closed rather than answering with an empty corpus.
 * Only the error name is logged, never the message or any row content.
 */
export async function loadLegalKnowledgeBase(env: Pick<Env, 'LEGAL_KB_DB' | 'LEGAL_CHAT_VERIFIED_CORPUS_VERSION'>): Promise<KnowledgeBase | null> {
  if (!env.LEGAL_KB_DB) return null;
  try {
    const version = env.LEGAL_CHAT_VERIFIED_CORPUS_VERSION;
    if (version === undefined) {
      const kb = await loadKnowledgeBaseFromD1(env.LEGAL_KB_DB);
      return kb.rows.length > 0 ? kb : null;
    }
    const ids = generalReviewedSectionIds(version);
    if (!ids) return null;
    const kb = await loadKnowledgeBaseFromD1(env.LEGAL_KB_DB, { reviewedSnapshotSectionIds: ids });
    return await verifyGeneralReviewedCorpus(kb, version);
  } catch (e) {
    console.error('LEGAL_KB_LOAD_FAILED', e instanceof Error ? e.name : 'unknown');
    return null;
  }
}

/**
 * Returns the wired dependencies, or null when anything is missing. Null means 503, with no writes.
 * Both gates must pass: the store confirmation flag (checked first, so no database is read while it is off)
 * and a knowledge base loaded from D1.
 */
async function legalChatDeps(env: Env, fetcher: typeof fetch, uid: string, reviewedAiRequested: boolean): Promise<LegalChatDeps | null> {
  if (env.LEGAL_CHAT_STORE_CONFIRMED !== 'true') return null;
  const kb = await loadLegalKnowledgeBase(env);
  if (!kb) return null;
  let rest: ReturnType<typeof createRest>;
  try {
    rest = createRest(env, fetcher);
  } catch {
    return null;
  }
  const reviewedSourcesOnly = env.LEGAL_CHAT_VERIFIED_CORPUS_VERSION !== undefined;
  // Every paid model call is authorized first: emergency stop, then per-account and platform daily caps, all fail-closed.
  // A refusal throws before the provider is reached; the chat service then drops only the optional narrative.
  let model: ReturnType<typeof legalModelForAnalyzer> | undefined;
  if ((!reviewedSourcesOnly || reviewedAiRequested) && env.LEGAL_CHAT_LLM_ENABLED === 'true') {
    const rpc = createStagingCreditRpc(env as never, fetcher);
    const counter: CapCounter = (key, limit) => takeCapUnit(key, crypto.randomUUID(), limit, rpc);
    model = guardLegalModel(legalModelForAnalyzer(createCloudflareGenerateFn(env, fetcher)), () =>
      authorizeLegalModelCall({ env, uid, counter }),
    );
  }
  return {
    rows: kb.rows,
    authorityCitations: kb.authorityCitations,
    today: new Date().toISOString().slice(0, 10),
    cases: createSupabaseCaseProvider(rest, supabaseObjectStore(env, fetcher)),
    store: createSupabaseChatbotStore(rest),
    model,
    reviewedSourcesOnly,
    reviewedAiRequested,
    isMatterReviewer: (uid, matterId) => isInvitedMatterReviewer(rest, { uid, matterId }),
  };
}

export const onRequestPost = async ({ request, env }: { request: Request; env: Env }): Promise<Response> => {
  if (!isLegalChatEnabled({ LEGAL_CHAT_ENABLED: env.LEGAL_CHAT_ENABLED })) {
    return Response.json({ error: 'NOT_FOUND' }, { status: 404, headers: DEFAULT_HEADERS });
  }

  const identity = await verifyFirebaseRequest(request, env as never);
  if (identity.status !== 'verified') {
    return Response.json(
      { error: 'SIGN_IN_REQUIRED' },
      { status: identity.status === 'unavailable' ? 503 : 401, headers: DEFAULT_HEADERS },
    );
  }

  const deps = await legalChatDeps(env, fetch, identity.uid, request.headers.get('X-Reviewed-AI') === '1');
  if (!deps) {
    return Response.json({ error: 'CHATBOT_STORE_NOT_CONFIGURED' }, { status: 503, headers: DEFAULT_HEADERS });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: 'INVALID_REQUEST', message: 'A JSON body is required.' }, { status: 400, headers: DEFAULT_HEADERS });
  }

  const result = await handleLegalChat({ uid: identity.uid }, body, deps);
  return Response.json(result.body, { status: result.status, headers: DEFAULT_HEADERS });
};

/** Other methods: hidden (404) while the flag is off, 405 when it is on. */
export const onRequest = async ({ env }: { request: Request; env: Env }): Promise<Response> => {
  if (!isLegalChatEnabled({ LEGAL_CHAT_ENABLED: env.LEGAL_CHAT_ENABLED })) {
    return Response.json({ error: 'NOT_FOUND' }, { status: 404, headers: DEFAULT_HEADERS });
  }
  return Response.json({ error: 'METHOD_NOT_ALLOWED' }, { status: 405, headers: { ...DEFAULT_HEADERS, Allow: 'POST' } });
};
