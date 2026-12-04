/**
 * Cloudflare Pages Functions - Legal chat (feature-flagged, default OFF).
 *
 * POST /api/v2/legal-chat
 *
 * - Returns 404 unless LEGAL_CHAT_ENABLED is exactly "true". The existing chatbot is unaffected.
 * - Requires a verified Firebase ID token. The account is taken from the token, never from the body.
 * - Persistence and case access are wired in legalChatDeps(), behind LEGAL_CHAT_STORE_CONFIRMED === "true"
 *   and a knowledge-base loader that does not exist yet. Until both pass, the route answers 503 and writes nothing.
 *   Do not set LEGAL_CHAT_STORE_CONFIRMED until the chatbot migration is applied to a verified staging database.
 */
import { verifyFirebaseRequest } from '../_auth-check';
import { handleLegalChat, isLegalChatEnabled, type LegalChatDeps } from '../../../shared/legal-intelligence/chat-service';
import { createSupabaseCaseProvider, createSupabaseChatbotStore } from '../../../shared/legal-intelligence/supabase-chat-adapters';
import { legalModelFromGenerate } from '../../../shared/legal-intelligence/llm-port';
import { createRest, type CaseEnv } from '../_parent-cases';
import { supabaseObjectStore } from '../_case-documents';
import { createCloudflareGenerateFn, type ModelAdapterEnv } from '../_analyzer-model-adapter';

const DEFAULT_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

interface Env extends CaseEnv, ModelAdapterEnv {
  LEGAL_CHAT_ENABLED?: string;
  /** Set to "true" to add the model narrative. Off by default; costs money when on. */
  LEGAL_CHAT_LLM_ENABLED?: string;
  /** Set to "true" only after Chris confirms the Supabase target is staging and the chatbot tables are applied there. */
  LEGAL_CHAT_STORE_CONFIRMED?: string;
}

/**
 * Returns the wired dependencies, or null when anything is missing. Null means 503, with no writes.
 * Both gates must pass: the store confirmation flag and a knowledge base loader. The knowledge base
 * is not yet loaded from D1, so the second gate is always closed for now.
 */
function legalChatDeps(env: Env, fetcher: typeof fetch): LegalChatDeps | null {
  if (env.LEGAL_CHAT_STORE_CONFIRMED !== 'true') return null;
  const kb = loadLegalKnowledgeBase();
  if (!kb) return null;
  let rest: ReturnType<typeof createRest>;
  try {
    rest = createRest(env, fetcher);
  } catch {
    return null;
  }
  const model =
    env.LEGAL_CHAT_LLM_ENABLED === 'true' ? legalModelFromGenerate(createCloudflareGenerateFn(env, fetcher)) : undefined;
  return {
    rows: kb.rows,
    authorityCitations: kb.authorityCitations,
    today: new Date().toISOString().slice(0, 10),
    cases: createSupabaseCaseProvider(rest, supabaseObjectStore(env, fetcher)),
    store: createSupabaseChatbotStore(rest),
    model,
  };
}

/** Placeholder until the D1 knowledge-base loader exists. Returns null so the route stays closed. */
function loadLegalKnowledgeBase(): { rows: LegalChatDeps['rows']; authorityCitations: LegalChatDeps['authorityCitations'] } | null {
  return null;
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

  const deps = legalChatDeps(env, fetch);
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
