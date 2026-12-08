/**
 * Cloudflare Pages Function - Navigator assistant memory (feature-flagged, default OFF).
 *
 * GET    /api/v2/navigator-memory?case_id=<uuid>     list what the assistant remembers (case_id omitted: general notes)
 * PATCH  /api/v2/navigator-memory  {id, content?, kind?}   correct a note
 * DELETE /api/v2/navigator-memory?id=<uuid>          forget one note
 * DELETE /api/v2/navigator-memory?all=true&case_id=  forget everything for that case (or general notes)
 *
 * 404 unless NAVIGATOR_CHAT_ENABLED is "true"; 503 until LEGAL_CHAT_STORE_CONFIRMED and NAVIGATOR_MEMORY_STORE_CONFIRMED
 * are both "true". Every query is scoped to the verified uid.
 */
import { verifyFirebaseRequest } from '../_auth-check';
import { isMemoryKind, normalizeMemoryContent, type MemoryStore } from '../../../shared/navigator-ai/memory';
import { createSupabaseMemoryStore } from '../../../shared/navigator-ai/supabase-adapters';
import { isNavigatorEnabled, json, notFound, tryRest, verifiedUid, type NavigatorEnv } from './_navigator-env';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface Ctx {
  request: Request;
  env: NavigatorEnv;
  deps?: { fetcher?: typeof fetch; authenticate?: typeof verifyFirebaseRequest; store?: MemoryStore };
}

function memoryStore(env: NavigatorEnv, fetcher: typeof fetch): MemoryStore | null {
  if (env.LEGAL_CHAT_STORE_CONFIRMED !== 'true' || env.NAVIGATOR_MEMORY_STORE_CONFIRMED !== 'true') return null;
  const rest = tryRest(env, fetcher);
  return rest ? createSupabaseMemoryStore(rest) : null;
}

function caseParam(url: URL): string | null | undefined {
  const raw = url.searchParams.get('case_id');
  if (!raw) return null;
  return UUID.test(raw) ? raw : undefined;
}

export const onRequest = async ({ request, env, deps = {} }: Ctx): Promise<Response> => {
  if (!isNavigatorEnabled(env)) return notFound();
  const uid = await verifiedUid(request, env, deps.authenticate);
  if (uid instanceof Response) return uid;
  const store = deps.store ?? memoryStore(env, deps.fetcher ?? fetch);
  if (!store) return json({ error: 'MEMORY_NOT_CONFIGURED', message: 'Memory is not turned on yet.' }, 503);
  const url = new URL(request.url);
  try {
    if (request.method === 'GET') {
      const caseId = caseParam(url);
      if (caseId === undefined) return json({ error: 'INVALID_REQUEST', message: 'case_id is not valid.' }, 400);
      const items = await store.list(uid, caseId);
      return json({ items: items.map(({ userId: _u, ...rest }) => rest) });
    }
    if (request.method === 'PATCH') {
      let body: Record<string, unknown>;
      try { body = (await request.json()) as Record<string, unknown>; } catch { return json({ error: 'INVALID_REQUEST', message: 'A JSON body is required.' }, 400); }
      const id = typeof body?.id === 'string' && UUID.test(body.id) ? body.id : null;
      const content = body.content === undefined ? undefined : normalizeMemoryContent(body.content);
      const kind = body.kind === undefined ? undefined : isMemoryKind(body.kind) ? body.kind : null;
      if (!id || content === null || kind === null || (content === undefined && kind === undefined)) {
        return json({ error: 'INVALID_REQUEST', message: 'Send the note id and new text (3 to 400 characters).' }, 400);
      }
      const updated = await store.update(uid, id, { content, kind });
      if (!updated) return json({ error: 'NOT_FOUND', message: 'That note was not found.' }, 404);
      const { userId: _u, ...item } = updated;
      return json({ item });
    }
    if (request.method === 'DELETE') {
      if (url.searchParams.get('all') === 'true') {
        const caseId = caseParam(url);
        if (caseId === undefined) return json({ error: 'INVALID_REQUEST', message: 'case_id is not valid.' }, 400);
        return json({ deleted: await store.removeAll(uid, caseId) });
      }
      const id = url.searchParams.get('id');
      if (!id || !UUID.test(id)) return json({ error: 'INVALID_REQUEST', message: 'id is required.' }, 400);
      const ok = await store.remove(uid, id);
      return ok ? json({ deleted: 1 }) : json({ error: 'NOT_FOUND', message: 'That note was not found.' }, 404);
    }
    return json({ error: 'METHOD_NOT_ALLOWED' }, 405, { Allow: 'GET, PATCH, DELETE' });
  } catch {
    return json({ error: 'MEMORY_UNAVAILABLE', message: 'Memory could not be reached. Try again shortly.' }, 503);
  }
};
