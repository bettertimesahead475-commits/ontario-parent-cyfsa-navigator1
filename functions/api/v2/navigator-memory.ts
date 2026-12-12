/**
 * Cloudflare Pages Function - Navigator assistant memory (feature-flagged, default OFF).
 *
 * GET    /api/v2/navigator-memory?case_id=<uuid>[&history=true]   notes (and, with history, earlier versions)
 * PATCH  /api/v2/navigator-memory  {id, content?, category?}      correct a note: a new parent-confirmed version
 * PATCH  /api/v2/navigator-memory  {id, action: "confirm"}         confirm a note; notes that conflict with it are retired
 * DELETE /api/v2/navigator-memory?id=<uuid>                       forget one note and its earlier versions
 * DELETE /api/v2/navigator-memory?all=true&case_id=               forget everything for that case (or general notes)
 *
 * 404 unless NAVIGATOR_CHAT_ENABLED is "true"; 503 until LEGAL_CHAT_STORE_CONFIRMED and NAVIGATOR_MEMORY_STORE_CONFIRMED
 * are both "true". Every query is scoped to the verified uid. A write against a note that changed meanwhile gets 409.
 */
import { verifyFirebaseRequest } from '../_auth-check';
import { isMemoryCategory, MemoryConflictError, normalizeMemoryContent, type MemoryItem, type MemoryStore } from '../../../shared/navigator-ai/memory';
import { confirmOps, editOps } from '../../../shared/navigator-ai/memory-reconcile';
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

function caseParam(raw: string | null | undefined): string | null | undefined {
  if (raw == null || raw === '') return null;
  return typeof raw === 'string' && UUID.test(raw) ? raw : undefined;
}

const publicItem = ({ userId: _u, ...rest }: MemoryItem) => rest;

export const onRequest = async ({ request, env, deps = {} }: Ctx): Promise<Response> => {
  if (!isNavigatorEnabled(env)) return notFound();
  const uid = await verifiedUid(request, env, deps.authenticate);
  if (uid instanceof Response) return uid;
  const store = deps.store ?? memoryStore(env, deps.fetcher ?? fetch);
  if (!store) return json({ error: 'MEMORY_NOT_CONFIGURED', message: 'Memory is not turned on yet.' }, 503);
  const url = new URL(request.url);
  try {
    if (request.method === 'GET') {
      const caseId = caseParam(url.searchParams.get('case_id'));
      if (caseId === undefined) return json({ error: 'INVALID_REQUEST', message: 'case_id is not valid.' }, 400);
      const items = await store.list(uid, caseId, { includeHistory: url.searchParams.get('history') === 'true' });
      return json({ items: items.map(publicItem) });
    }
    if (request.method === 'PATCH') {
      let body: Record<string, unknown>;
      try { body = (await request.json()) as Record<string, unknown>; } catch { return json({ error: 'INVALID_REQUEST', message: 'A JSON body is required.' }, 400); }
      const id = typeof body?.id === 'string' && UUID.test(body.id) ? body.id : null;
      const caseId = caseParam(body?.case_id as string | null | undefined);
      if (!id || caseId === undefined) return json({ error: 'INVALID_REQUEST', message: 'Send the note id.' }, 400);
      const all = await store.list(uid, caseId, { includeHistory: true });
      if (body.action === 'confirm') {
        const ops = confirmOps(all, id);
        if (!ops) return json({ error: 'NOT_FOUND', message: 'That note was not found.' }, 404);
        const out = await store.apply(uid, caseId, ops);
        const item = out.find((i) => i.id === id);
        return json({ item: item ? publicItem(item) : null });
      }
      const content = body.content === undefined ? undefined : normalizeMemoryContent(body.content);
      const category = body.category === undefined ? undefined : isMemoryCategory(body.category) ? body.category : null;
      if (content === null || category === null || (content === undefined && category === undefined)) {
        return json({ error: 'INVALID_REQUEST', message: 'Send the note id and new text (3 to 400 characters).' }, 400);
      }
      const edit = editOps(all, id, { content, category });
      if (!edit) return json({ error: 'NOT_FOUND', message: 'That note was not found.' }, 404);
      const out = await store.apply(uid, caseId, edit.ops);
      const item = out.find((i) => i.id === edit.record.id);
      return json({ item: item ? publicItem(item) : null });
    }
    if (request.method === 'DELETE') {
      if (url.searchParams.get('all') === 'true') {
        const caseId = caseParam(url.searchParams.get('case_id'));
        if (caseId === undefined) return json({ error: 'INVALID_REQUEST', message: 'case_id is not valid.' }, 400);
        return json({ deleted: await store.removeAll(uid, caseId) });
      }
      const id = url.searchParams.get('id');
      if (!id || !UUID.test(id)) return json({ error: 'INVALID_REQUEST', message: 'id is required.' }, 400);
      const ok = await store.remove(uid, id);
      return ok ? json({ deleted: 1 }) : json({ error: 'NOT_FOUND', message: 'That note was not found.' }, 404);
    }
    return json({ error: 'METHOD_NOT_ALLOWED' }, 405, { Allow: 'GET, PATCH, DELETE' });
  } catch (e) {
    if (e instanceof MemoryConflictError) return json({ error: 'MEMORY_CONFLICT', message: 'That note changed in another window. Reload and try again.' }, 409);
    return json({ error: 'MEMORY_UNAVAILABLE', message: 'Memory could not be reached. Try again shortly.' }, 503);
  }
};
