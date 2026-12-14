/**
 * Chatbot history for the signed-in owner: list sessions, read one with its messages, rename, delete.
 * Gated like the chat itself: 404 unless LEGAL_CHAT_ENABLED is on, and 503 unless LEGAL_CHAT_STORE_CONFIRMED is "true"
 * (the chatbot tables must be applied to a verified staging database first). Identity comes only from the verified
 * Firebase token, and every query is owner-scoped in shared/legal-intelligence/chat-history.ts.
 *
 *   GET    /api/v2/legal-chat-history                 list sessions (newest first)
 *   GET    /api/v2/legal-chat-history?session=<id>    one session with its messages
 *   PATCH  /api/v2/legal-chat-history                 body {session_id, title}
 *   DELETE /api/v2/legal-chat-history?session=<id>    delete a session, its messages and Navigator memory taken from it
 */
import { verifyFirebaseRequest } from '../_auth-check';
import { createRest, type CaseEnv } from '../_parent-cases';
import { isLegalChatEnabled } from '../../../shared/legal-intelligence/chat-service';
import {
  deleteSession, getSessionWithMessages, listSessions, renameSession,
} from '../../../shared/legal-intelligence/chat-history';
import type { RestCall } from '../../../shared/legal-intelligence/supabase-chat-adapters';
import { purgeSessionMemory } from '../../../shared/navigator-ai/supabase-adapters';

interface Env extends CaseEnv {
  LEGAL_CHAT_ENABLED?: string;
  LEGAL_CHAT_STORE_CONFIRMED?: string;
  NAVIGATOR_MEMORY_STORE_CONFIRMED?: string;
}

export interface HistoryDeps {
  authenticate?: typeof verifyFirebaseRequest;
  rest?: RestCall;
  fetcher?: typeof fetch;
}

const HEADERS = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: HEADERS });
const MAX_BODY_BYTES = 2048;

export async function handleChatHistory(request: Request, env: Env, deps: HistoryDeps = {}): Promise<Response> {
  if (!isLegalChatEnabled({ LEGAL_CHAT_ENABLED: env.LEGAL_CHAT_ENABLED })) return json({ error: 'NOT_FOUND' }, 404);
  if (!['GET', 'PATCH', 'DELETE'].includes(request.method)) {
    return new Response(JSON.stringify({ error: 'METHOD_NOT_ALLOWED' }), {
      status: 405, headers: { ...HEADERS, 'Content-Type': 'application/json', Allow: 'GET, PATCH, DELETE' },
    });
  }

  const identity = await (deps.authenticate || verifyFirebaseRequest)(request, env as never);
  if (identity.status !== 'verified') {
    return json({ error: 'SIGN_IN_REQUIRED' }, identity.status === 'unavailable' ? 503 : 401);
  }
  if (env.LEGAL_CHAT_STORE_CONFIRMED !== 'true') return json({ error: 'CHATBOT_STORE_NOT_CONFIGURED' }, 503);

  let rest: RestCall;
  try {
    rest = deps.rest ?? createRest(env, deps.fetcher || fetch);
  } catch {
    return json({ error: 'CHATBOT_STORE_UNAVAILABLE' }, 503);
  }

  const url = new URL(request.url);
  const sessionParam = url.searchParams.get('session');
  try {
    if (request.method === 'GET') {
      if (sessionParam !== null) {
        const found = await getSessionWithMessages(rest, identity.uid, sessionParam);
        return found ? json(found) : json({ error: 'NOT_FOUND' }, 404);
      }
      return json({ sessions: await listSessions(rest, identity.uid) });
    }

    if (request.method === 'DELETE') {
      if (!sessionParam) return json({ error: 'INVALID_REQUEST', message: 'session is required.' }, 400);
      // The tables are shared with the Navigator assistant: memory taken from this conversation goes with it.
      if (env.NAVIGATOR_MEMORY_STORE_CONFIRMED === 'true') await purgeSessionMemory(rest, identity.uid, sessionParam);
      const removed = await deleteSession(rest, identity.uid, sessionParam);
      return removed ? json({ deleted: true }) : json({ error: 'NOT_FOUND' }, 404);
    }

    // PATCH: rename
    const text = await request.text();
    if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) return json({ error: 'BODY_TOO_LARGE' }, 413);
    let body: unknown;
    try { body = JSON.parse(text); } catch { return json({ error: 'INVALID_REQUEST', message: 'A JSON body is required.' }, 400); }
    const b = (body && typeof body === 'object' && !Array.isArray(body)) ? body as Record<string, unknown> : {};
    if (typeof b.session_id !== 'string' || typeof b.title !== 'string') {
      return json({ error: 'INVALID_REQUEST', message: 'session_id and title must be strings.' }, 400);
    }
    if (!b.title.trim()) return json({ error: 'INVALID_REQUEST', message: 'title must not be empty.' }, 400);
    const renamed = await renameSession(rest, identity.uid, b.session_id, b.title);
    return renamed ? json({ renamed: true }) : json({ error: 'NOT_FOUND' }, 404);
  } catch {
    return json({ error: 'CHATBOT_STORE_UNAVAILABLE' }, 503);
  }
}

export const onRequest = (context: { request: Request; env: Env }) => handleChatHistory(context.request, context.env);
