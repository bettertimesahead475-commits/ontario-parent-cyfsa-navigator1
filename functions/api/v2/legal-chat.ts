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
import { loadKnowledgeBaseFromD1, sha256Hex, type D1Like, type KnowledgeBase } from '../../../shared/legal-intelligence/d1-kb';
import { createSupabaseCaseProvider, createSupabaseChatbotStore, isInvitedMatterReviewer } from '../../../shared/legal-intelligence/supabase-chat-adapters';
import { legalModelFromGenerate, type AnalyzerGenerateLike, type LegalModel } from '../../../shared/legal-intelligence/llm-port';
import { ANALYZER_MODELS } from '../../../api/services/analyzerModels';
import { createRest, type CaseEnv } from '../_parent-cases';
import { supabaseObjectStore } from '../_case-documents';
import { createCloudflareGenerateFn, type ModelAdapterEnv } from '../_analyzer-model-adapter';
import { authorizeLegalModelCall, guardLegalModel, type CapCounter, type LegalChatBudgetEnv } from '../../../shared/legal-intelligence/chat-budget';
import { takeCapUnit } from '../_free-trial';
import { createStagingCreditRpc } from '../_staging-credit-rpc';

export const REVIEWED_CORPUS_VERSION = 'on-cyfsa-part-v-starter-2026-12-06';
const REVIEWED_AUTHORITY_ID = 'cyfsa_2017_part_v_starter';
const REVIEWED_HASHES: Readonly<Record<string, string>> = {
  '79': 'd5d2560796ac1f0cccf88877baa82b1643b4b33e85ca6e9487e85fb522a9a23a',
  '88': 'a3ad49da0e7a84a86a3b23eb45045dade9dda323f5c4ec5770335e600563baa9',
  '89': '4be134fb0595e89627193b4a501dd36eedfca5eb2fa1a854492d81f40ab2fb4a',
  '90': 'b874daff9d61103c5333eece761512f763053670c3664bbaba3fc922faf55f7a',
  '94': '9c37e2a4d6f1d2f340d1d2d3ad741cbd69ff88a89f3953640009f6aaffb334c4',
  '101': 'f9471d4126c11ecee5b0c373805f8ca363236570fddf785f26b2034453e2928f',
  '102': '1c759f9d9e639cd40de7b96749b3eda02413d294b67c32dc735f3802f6e598ae',
};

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
  /** Turns on the reviewed, no-provider starter corpus. Unknown versions fail closed. */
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
    const kb = await loadKnowledgeBaseFromD1(env.LEGAL_KB_DB);
    if (env.LEGAL_CHAT_VERIFIED_CORPUS_VERSION === undefined) return kb.rows.length > 0 ? kb : null;
    if (env.LEGAL_CHAT_VERIFIED_CORPUS_VERSION !== REVIEWED_CORPUS_VERSION) return null;
    const candidates = kb.rows.filter((row) =>
      row.corpus_version === REVIEWED_CORPUS_VERSION && row.authority_id === REVIEWED_AUTHORITY_ID &&
      row.source_url === 'https://www.ontario.ca/laws/statute/17c14' &&
      row.effective_date === '2026-07-01' && !row.superseded_date &&
      REVIEWED_HASHES[row.section_number] === row.content_hash &&
      row.text.trim().length > 0 && row.text.length <= 700,
    );
    const verified = await Promise.all(candidates.map(async (row) =>
      (await sha256Hex(row.text)) === REVIEWED_HASHES[row.section_number] ? row : null,
    ));
    const rows = verified.filter((row): row is NonNullable<typeof row> => row !== null);
    if (new Set(rows.map((row) => row.section_number)).size !== Object.keys(REVIEWED_HASHES).length) return null;
    return { rows, authorityCitations: [...new Set(rows.map((row) => row.citation))] };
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
async function legalChatDeps(env: Env, fetcher: typeof fetch, uid: string): Promise<LegalChatDeps | null> {
  if (env.LEGAL_CHAT_STORE_CONFIRMED !== 'true') return null;
  const kb = await loadLegalKnowledgeBase(env);
  if (!kb) return null;
  let rest: ReturnType<typeof createRest>;
  try {
    rest = createRest(env, fetcher);
  } catch {
    return null;
  }
  const reviewedSourcesOnly = env.LEGAL_CHAT_VERIFIED_CORPUS_VERSION === REVIEWED_CORPUS_VERSION;
  // Every paid model call is authorized first: emergency stop, then per-account and platform daily caps, all fail-closed.
  // A refusal throws before the provider is reached; the chat service then drops only the optional narrative.
  let model: ReturnType<typeof legalModelForAnalyzer> | undefined;
  if (!reviewedSourcesOnly && env.LEGAL_CHAT_LLM_ENABLED === 'true') {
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

  const deps = await legalChatDeps(env, fetch, identity.uid);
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
