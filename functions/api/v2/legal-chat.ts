/**
 * Cloudflare Pages Functions - Legal chat (feature-flagged, default OFF).
 *
 * POST /api/v2/legal-chat
 *
 * - Returns 404 unless LEGAL_CHAT_ENABLED is exactly "true". The existing chatbot is unaffected.
 * - Requires a verified Firebase ID token. The account is taken from the token, never from the body.
 * - Persistence and case access are injected through legalChatDeps(). Until the chatbot tables are
 *   applied to a verified staging database, legalChatDeps() returns null and the route answers 503.
 *   Nothing is written to any database by this route.
 */
import { verifyFirebaseRequest } from '../_auth-check';
import { handleLegalChat, isLegalChatEnabled, type LegalChatDeps } from '../../../shared/legal-intelligence/chat-service';

const DEFAULT_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

interface Env {
  FIREBASE_PROJECT_ID?: string;
  LEGAL_CHAT_ENABLED?: string;
}

/**
 * Returns the wired dependencies, or null when the chatbot store is not configured.
 * The Supabase-backed ChatbotStore and ReadOnlyCaseProvider are added after the migration is verified.
 */
function legalChatDeps(_env: Env): LegalChatDeps | null {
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

  const deps = legalChatDeps(env);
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
