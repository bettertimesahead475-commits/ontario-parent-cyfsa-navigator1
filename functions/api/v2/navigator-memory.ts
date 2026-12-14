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
 * are both "true". Every query is scoped to the verified uid. Reading or changing a case's notes also needs the caller to
 * own that case: an invited reviewer gets 404. Deleting never does: it only ever removes the caller's own rows, and
 * forgetting stays available when there are no active notes, or after the case is gone.
 * Errors: 409 MEMORY_CONFLICT (changed in another window), 422 MEMORY_FULL, 400 MEMORY_INVALID, 404 NOT_FOUND (also for a
 * source or linked version that is not the caller's), 503 MEMORY_UNAVAILABLE.
 */
import { verifyFirebaseRequest } from '../_auth-check';
import {
  isMemoryCategory, MAX_MEMORY_ITEMS, MemoryConflictError, MemoryFullError, MemoryInvalidError, MemoryOwnershipError, normalizeMemoryContent,
  type MemoryItem, type MemoryStore,
} from '../../../shared/navigator-ai/memory';
import { confirmOps, editOps } from '../../../shared/navigator-ai/memory-reconcile';
import { createSupabaseMemoryStore, isCaseOwner } from '../../../shared/navigator-ai/supabase-adapters';
import type { RestCall } from '../../../shared/legal-intelligence/supabase-chat-adapters';
import { isNavigatorEnabled, json, notFound, tryRest, verifiedUid, type NavigatorEnv } from './_navigator-env';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface Ctx {
  request: Request;
  env: NavigatorEnv;
  deps?: {
    fetcher?: typeof fetch; authenticate?: typeof verifyFirebaseRequest; store?: MemoryStore; rest?: RestCall;
    /** Whether uid owns caseId. Default: the Case Workspace ownership lookup. */
    ownsCase?: (uid: string, caseId: string) => Promise<boolean>;
  };
}

const NOT_FOUND = { error: 'NOT_FOUND', message: 'That note was not found.' };
const CASE_NOT_FOUND = { error: 'CASE_NOT_FOUND', message: 'That case was not found in your account.' };

function caseParam(raw: string | null | undefined): string | null | undefined {
  if (raw == null || raw === '') return null;
  return typeof raw === 'string' && UUID.test(raw) ? raw : undefined;
}

const publicItem = ({ userId: _u, ...rest }: MemoryItem) => rest;

export const onRequest = async ({ request, env, deps = {} }: Ctx): Promise<Response> => {
  if (!isNavigatorEnabled(env)) return notFound();
  const uid = await verifiedUid(request, env, deps.authenticate);
  if (uid instanceof Response) return uid;
  const configured = env.LEGAL_CHAT_STORE_CONFIRMED === 'true' && env.NAVIGATOR_MEMORY_STORE_CONFIRMED === 'true';
  const rest = deps.rest ?? (configured && (!deps.store || !deps.ownsCase) ? tryRest(env, deps.fetcher ?? fetch) : null);
  const store = deps.store ?? (configured && rest ? createSupabaseMemoryStore(rest) : null);
  if (!store) return json({ error: 'MEMORY_NOT_CONFIGURED', message: 'Memory is not turned on yet.' }, 503);
  const ownsCase = deps.ownsCase ?? (rest ? (u: string, c: string) => isCaseOwner(rest, u, c) : null);
  /** Reads and edits of a case's notes: only the case owner. Fails closed when ownership cannot be checked. */
  const ownerOnly = async (caseId: string | null): Promise<Response | null> => {
    if (caseId === null) return null;
    if (!ownsCase) return json({ error: 'MEMORY_UNAVAILABLE', message: 'Memory could not be reached. Try again shortly.' }, 503);
    return (await ownsCase(uid, caseId)) ? null : json(CASE_NOT_FOUND, 404);
  };
  const url = new URL(request.url);
  try {
    if (request.method === 'GET') {
      const caseId = caseParam(url.searchParams.get('case_id'));
      if (caseId === undefined) return json({ error: 'INVALID_REQUEST', message: 'case_id is not valid.' }, 400);
      const denied = await ownerOnly(caseId);
      if (denied) return denied;
      const items = await store.list(uid, caseId, { includeHistory: url.searchParams.get('history') === 'true' });
      return json({ items: items.map(publicItem) });
    }
    if (request.method === 'PATCH') {
      let body: Record<string, unknown>;
      try { body = (await request.json()) as Record<string, unknown>; } catch { return json({ error: 'INVALID_REQUEST', message: 'A JSON body is required.' }, 400); }
      const id = typeof body?.id === 'string' && UUID.test(body.id) ? body.id : null;
      const caseId = caseParam(body?.case_id as string | null | undefined);
      if (!id || caseId === undefined) return json({ error: 'INVALID_REQUEST', message: 'Send the note id.' }, 400);
      const denied = await ownerOnly(caseId);
      if (denied) return denied;
      const all = await store.list(uid, caseId, { includeHistory: true });
      if (body.action === 'confirm') {
        const ops = confirmOps(all, id);
        if (!ops) return json(NOT_FOUND, 404);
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
      if (!edit) return json(NOT_FOUND, 404);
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
      const deleted = await store.remove(uid, id);
      return deleted > 0 ? json({ deleted }) : json(NOT_FOUND, 404);
    }
    return json({ error: 'METHOD_NOT_ALLOWED' }, 405, { Allow: 'GET, PATCH, DELETE' });
  } catch (e) {
    if (e instanceof MemoryConflictError) return json({ error: 'MEMORY_CONFLICT', message: 'That note changed in another window. Reload and try again.' }, 409);
    if (e instanceof MemoryFullError) return json({ error: 'MEMORY_FULL', message: `Memory is full (${MAX_MEMORY_ITEMS} notes). Delete notes you no longer need, then try again.` }, 422);
    if (e instanceof MemoryOwnershipError) return json(NOT_FOUND, 404);
    if (e instanceof MemoryInvalidError) return json({ error: 'MEMORY_INVALID', message: 'That change could not be saved. Reload and try again.' }, 400);
    return json({ error: 'MEMORY_UNAVAILABLE', message: 'Memory could not be reached. Try again shortly.' }, 503);
  }
};
