/**
 * Cloudflare Pages Function - Navigator conversation history (feature-flagged, default OFF).
 *
 *   GET    /api/v2/navigator-history                 the caller's conversations, newest first
 *   GET    /api/v2/navigator-history?q=<text>        conversations whose title or messages contain the text
 *   GET    /api/v2/navigator-history?session=<id>    one conversation with its visible messages
 *   PATCH  /api/v2/navigator-history                 body {session_id, title}: rename
 *   DELETE /api/v2/navigator-history?session=<id>    delete a conversation, its messages and the memory taken from it
 *
 * 404 unless NAVIGATOR_CHAT_ENABLED is "true"; 503 until LEGAL_CHAT_STORE_CONFIRMED is "true". Shares the chatbot
 * tables with the earlier legal chat, so conversations saved there are listed and can be continued here.
 * Identity comes only from the verified Firebase token; every query is filtered by that uid.
 */
import { verifyFirebaseRequest } from '../_auth-check';
import { deleteSession, listSessions, renameSession } from '../../../shared/legal-intelligence/chat-history';
import type { RestCall } from '../../../shared/legal-intelligence/supabase-chat-adapters';
import { getConversation, searchSessions, searchTerm } from '../../../shared/navigator-ai/history';
import { purgeSessionMemory } from '../../../shared/navigator-ai/supabase-adapters';
import { isNavigatorEnabled, json, notFound, tryRest, verifiedUid, type NavigatorEnv } from './_navigator-env';

const MAX_BODY_BYTES = 2048;

interface Ctx {
  request: Request;
  env: NavigatorEnv;
  deps?: { fetcher?: typeof fetch; authenticate?: typeof verifyFirebaseRequest; rest?: RestCall };
}

export const onRequest = async ({ request, env, deps = {} }: Ctx): Promise<Response> => {
  if (!isNavigatorEnabled(env)) return notFound();
  if (!['GET', 'PATCH', 'DELETE'].includes(request.method)) return json({ error: 'METHOD_NOT_ALLOWED' }, 405, { Allow: 'GET, PATCH, DELETE' });
  const uid = await verifiedUid(request, env, deps.authenticate);
  if (uid instanceof Response) return uid;
  if (env.LEGAL_CHAT_STORE_CONFIRMED !== 'true') return json({ error: 'HISTORY_NOT_CONFIGURED', message: 'Conversations are not saved yet.' }, 503);
  const rest = deps.rest ?? tryRest(env, deps.fetcher ?? fetch);
  if (!rest) return json({ error: 'HISTORY_UNAVAILABLE', message: 'Your conversations could not be loaded. Try again shortly.' }, 503);

  const url = new URL(request.url);
  const sessionParam = url.searchParams.get('session');
  try {
    if (request.method === 'GET') {
      if (sessionParam !== null) {
        const found = await getConversation(rest, uid, sessionParam);
        return found ? json(found) : json({ error: 'NOT_FOUND', message: 'That conversation was not found.' }, 404);
      }
      const raw = url.searchParams.get('q');
      const q = searchTerm(raw);
      if (raw !== null && raw.trim() && !q) return json({ sessions: [] });
      return json({ sessions: q ? await searchSessions(rest, uid, q) : await listSessions(rest, uid, 100) });
    }
    if (request.method === 'DELETE') {
      if (!sessionParam) return json({ error: 'INVALID_REQUEST', message: 'session is required.' }, 400);
      // Memory taken from this conversation, with the parent's quoted words, goes first, so a failure leaves nothing orphaned.
      if (env.NAVIGATOR_MEMORY_STORE_CONFIRMED === 'true') await purgeSessionMemory(rest, uid, sessionParam);
      return (await deleteSession(rest, uid, sessionParam)) ? json({ deleted: true }) : json({ error: 'NOT_FOUND', message: 'That conversation was not found.' }, 404);
    }
    const text = await request.text();
    if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) return json({ error: 'BODY_TOO_LARGE' }, 413);
    let body: Record<string, unknown>;
    try { body = JSON.parse(text); } catch { return json({ error: 'INVALID_REQUEST', message: 'A JSON body is required.' }, 400); }
    if (!body || typeof body !== 'object' || typeof body.session_id !== 'string' || typeof body.title !== 'string' || !body.title.trim()) {
      return json({ error: 'INVALID_REQUEST', message: 'Send the conversation id and a new title.' }, 400);
    }
    return (await renameSession(rest, uid, body.session_id, body.title)) ? json({ renamed: true }) : json({ error: 'NOT_FOUND', message: 'That conversation was not found.' }, 404);
  } catch {
    return json({ error: 'HISTORY_UNAVAILABLE', message: 'Your conversations could not be loaded. Try again shortly.' }, 503);
  }
};
