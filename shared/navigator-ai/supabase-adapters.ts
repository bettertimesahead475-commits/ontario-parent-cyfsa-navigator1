/**
 * Supabase adapters for the Navigator assistant. Every query is filtered by user_id = the verified Firebase uid.
 * Conversation rows use the existing chatbot tables. Memory uses navigator_memory, which exists only after
 * supabase/migrations_pending_approval/create_navigator_memory.sql is approved and applied.
 */
import { createSupabaseChatbotStore, type RestCall } from '../legal-intelligence/supabase-chat-adapters';
import {
  isMemoryAssertion, isMemoryCategory, isMemoryVerification, MAX_MEMORY_ITEMS, MemoryConflictError, MemoryFullError, MemoryInvalidError,
  MemoryOwnershipError, MemoryUnavailableError, withLiveConflicts,
  type MemoryItem, type MemoryOp, type MemoryStore,
} from './memory';
import { SUPERSEDED_MODE, type NavigatorStore, type StoredTurn } from './orchestrator';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const enc = encodeURIComponent;
export const MAX_HISTORY_ROWS = 400;

function rows(value: unknown): Array<Record<string, any>> {
  if (!Array.isArray(value)) throw new Error('UNEXPECTED_DATABASE_RESPONSE');
  return value as Array<Record<string, any>>;
}

export function createNavigatorStore(rest: RestCall): NavigatorStore {
  return {
    ...createSupabaseChatbotStore(rest),
    async listTurns(sessionId, userId) {
      if (!UUID.test(sessionId)) return [];
      const out = rows(await rest('GET',
        `chatbot_messages?select=id,role,mode,content,created_at&session_id=eq.${enc(sessionId)}&user_id=eq.${enc(userId)}&order=created_at.desc,id.desc&limit=${MAX_HISTORY_ROWS}`));
      return out.reverse().map((r): StoredTurn => ({ id: String(r.id), role: String(r.role), mode: r.mode ?? null, content: String(r.content ?? '') }));
    },
    async appendTurn({ sessionId, userId, role, mode, content, promptInjectionDetected }) {
      const out = rows(await rest('POST', 'chatbot_messages?select=id',
        [{ session_id: sessionId, user_id: userId, role, mode, content, prompt_injection_detected: promptInjectionDetected }], 'return=representation'));
      return out.length === 1 && UUID.test(String(out[0].id)) ? String(out[0].id) : null;
    },
    async touchSession(sessionId, userId) {
      if (!UUID.test(sessionId)) return;
      await rest('PATCH', `chatbot_sessions?id=eq.${enc(sessionId)}&user_id=eq.${enc(userId)}`, { updated_at: new Date().toISOString() }, 'return=minimal');
    },
    async markSuperseded(sessionId, userId, messageIds) {
      const ids = messageIds.filter((id) => UUID.test(id));
      if (!ids.length || !UUID.test(sessionId)) return;
      await rest('PATCH',
        `chatbot_messages?session_id=eq.${enc(sessionId)}&user_id=eq.${enc(userId)}&id=in.(${ids.map(enc).join(',')})`,
        { mode: SUPERSEDED_MODE }, 'return=minimal');
    },
  };
}

function memoryFrom(r: Record<string, any>): MemoryItem {
  const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);
  return {
    id: String(r.id),
    userId: String(r.user_id),
    caseId: r.case_id ? String(r.case_id) : null,
    category: isMemoryCategory(r.category) ? r.category : 'fact',
    content: String(r.content),
    slot: r.slot ?? null,
    value: r.value ?? null,
    assertion: isMemoryAssertion(r.assertion) ? r.assertion : 'stated',
    attributedTo: r.attributed_to ?? null,
    confidence: Number.isFinite(Number(r.confidence)) ? Number(r.confidence) : 0.5,
    verification: isMemoryVerification(r.verification) ? r.verification : 'user_reported',
    status: r.status === 'superseded' || r.status === 'retracted' ? r.status : 'active',
    source: r.source === 'user_edited' ? 'user_edited' : 'user_stated',
    sourceQuote: r.source_quote ?? null,
    sourceSessionId: r.source_session_id ? String(r.source_session_id) : null,
    sourceMessageId: r.source_message_id ? String(r.source_message_id) : null,
    supportingDocumentIds: list(r.supporting_document_ids),
    supersedes: r.supersedes ? String(r.supersedes) : null,
    supersededBy: r.superseded_by ? String(r.superseded_by) : null,
    conflictsWith: list(r.conflicts_with),
    version: Number(r.version) || 1,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

const uuidOrNull = (v: string | null) => (v && UUID.test(v) ? v : null);

/** camelCase op batch -> the snake_case JSON navigator_memory_apply expects. Ids that are not UUIDs are rejected. */
export function opsForDatabase(ops: readonly MemoryOp[]): unknown[] {
  return ops.map((op) => {
    if (op.op === 'insert') {
      const r = op.record;
      if (!UUID.test(r.id)) throw new Error('INVALID_MEMORY_ID');
      return {
        op: 'insert',
        record: {
          id: r.id, category: r.category, content: r.content, slot: r.slot, value: r.value, assertion: r.assertion,
          attributed_to: r.attributedTo, confidence: Math.round(r.confidence * 100) / 100, verification: r.verification,
          source: r.source, source_quote: r.sourceQuote, source_session_id: uuidOrNull(r.sourceSessionId),
          source_message_id: uuidOrNull(r.sourceMessageId), supporting_document_ids: r.supportingDocumentIds.slice(0, 5),
          supersedes: uuidOrNull(r.supersedes), conflicts_with: r.conflictsWith.filter((id) => UUID.test(id)).slice(0, 10),
        },
      };
    }
    if (!UUID.test(op.id)) throw new Error('INVALID_MEMORY_ID');
    if (op.op === 'supersede') return { op: 'supersede', id: op.id, version: op.version, by: op.by };
    if (op.op !== 'patch') return { op: op.op, id: op.id, version: op.version };
    const set: Record<string, unknown> = {};
    if (op.set.verification !== undefined) set.verification = op.set.verification;
    if (op.set.confidence !== undefined) set.confidence = Math.round(op.set.confidence * 100) / 100;
    if (op.set.assertion !== undefined) set.assertion = op.set.assertion;
    if (op.set.conflictsWith !== undefined) set.conflicts_with = op.set.conflictsWith.filter((id) => UUID.test(id)).slice(0, 10);
    if (op.set.supportingDocumentIds !== undefined) set.supporting_document_ids = op.set.supportingDocumentIds.slice(0, 5);
    return { op: 'patch', id: op.id, version: op.version, set };
  });
}

const caseFilter = (caseId: string | null) => (caseId ? `case_id=eq.${enc(caseId)}` : 'case_id=is.null');
const SELECT = 'select=*';
const MEMORY_ERRORS = new Set([MemoryConflictError, MemoryFullError, MemoryInvalidError, MemoryOwnershipError, MemoryUnavailableError]);

/**
 * Maps a failed store call to the memory error it reports. The REST client attaches {code, message} from PostgREST:
 * the SQLSTATE and, for tokens the SQL functions raise, the token itself. Anything unrecognised (network, timeout,
 * a missing function such as PGRST202 before a migration is applied) is MemoryUnavailableError, never a conflict.
 */
export function memoryErrorFrom(e: unknown): Error {
  if (e instanceof Error && MEMORY_ERRORS.has(e.constructor as never)) return e;
  const detail = e && typeof e === 'object' ? (e as { detail?: { code?: unknown; message?: unknown } }).detail : undefined;
  const code = typeof detail?.code === 'string' ? detail.code : null;
  const token = typeof detail?.message === 'string' ? detail.message : null;
  if (token === 'MEMORY_CONFLICT' || code === '40001' || code === '40P01') return new MemoryConflictError();
  if (token === 'MEMORY_FULL' || code === '54000') return new MemoryFullError();
  if (token === 'MEMORY_NOT_OWNED' || code === '42501' || code === '23503') return new MemoryOwnershipError();
  if (token === 'MEMORY_INVALID' || code === '22023' || code === '22P02' || code === '23514') return new MemoryInvalidError();
  return new MemoryUnavailableError();
}

async function guarded<T>(work: () => Promise<T>): Promise<T> {
  try { return await work(); } catch (e) { throw memoryErrorFrom(e); }
}

const idList = (ids: Iterable<string>) => [...new Set(ids)].map(enc).join(',');

/**
 * Before a batch is written: every source conversation and message it cites must be the caller's (and the message must
 * belong to that conversation), and every version it supersedes or is superseded by must be the caller's, in this case.
 * The database function enforces the same (see engineering/contracts/navigator-memory-sql.md); this check fails early
 * and keeps the error distinct.
 */
async function verifyReferences(rest: RestCall, userId: string, caseId: string | null, ops: readonly MemoryOp[]): Promise<void> {
  const inserted = new Set<string>();
  const linked = new Set<string>();
  const sessions = new Set<string>();
  const messages = new Map<string, string | null>();
  for (const op of ops) {
    if (op.op === 'insert') {
      const r = op.record;
      inserted.add(r.id);
      if (r.supersedes && UUID.test(r.supersedes)) linked.add(r.supersedes);
      const session = uuidOrNull(r.sourceSessionId);
      if (session) sessions.add(session);
      const message = uuidOrNull(r.sourceMessageId);
      if (message) messages.set(message, session);
    } else if (op.op === 'supersede') {
      if (!UUID.test(op.by)) throw new MemoryInvalidError('INVALID_MEMORY_ID');
      linked.add(op.by);
    }
  }
  for (const id of inserted) linked.delete(id);
  const owner = `user_id=eq.${enc(userId)}`;
  const [foundSessions, foundMessages, foundLinked] = await Promise.all([
    sessions.size ? rest('GET', `chatbot_sessions?select=id&${owner}&id=in.(${idList(sessions)})&limit=${sessions.size}`) : [],
    messages.size ? rest('GET', `chatbot_messages?select=id,session_id&${owner}&id=in.(${idList(messages.keys())})&limit=${messages.size}`) : [],
    linked.size ? rest('GET', `navigator_memory?select=id&${owner}&${caseFilter(caseId)}&id=in.(${idList(linked)})&limit=${linked.size}`) : [],
  ]);
  const ids = (v: unknown) => new Set(rows(v).map((r) => String(r.id)));
  const okSessions = ids(foundSessions);
  const okLinked = ids(foundLinked);
  const messageSession = new Map(rows(foundMessages).map((r) => [String(r.id), String(r.session_id)]));
  if ([...sessions].some((id) => !okSessions.has(id))) throw new MemoryOwnershipError();
  if ([...linked].some((id) => !okLinked.has(id))) throw new MemoryOwnershipError();
  for (const [message, session] of messages) {
    const actual = messageSession.get(message);
    if (!actual || (session !== null && actual !== session)) throw new MemoryOwnershipError();
  }
}

export function createSupabaseMemoryStore(rest: RestCall): MemoryStore {
  const listAll = async (userId: string, caseId: string | null, history: boolean) =>
    rows(await rest('GET', `navigator_memory?${SELECT}&user_id=eq.${enc(userId)}&${caseFilter(caseId)}${history ? '' : '&status=eq.active'}&order=created_at.asc&limit=${history ? MAX_MEMORY_ITEMS * 3 : MAX_MEMORY_ITEMS}`)).map(memoryFrom);
  return {
    async list(userId, caseId, options) {
      if (caseId && !UUID.test(caseId)) return [];
      return guarded(async () => withLiveConflicts(await listAll(userId, caseId, options?.includeHistory === true)));
    },
    async apply(userId, caseId, ops) {
      if (caseId && !UUID.test(caseId)) throw new MemoryInvalidError('INVALID_CASE');
      if (!ops.length) return [];
      let payload: unknown[];
      try { payload = opsForDatabase(ops); } catch { throw new MemoryInvalidError('INVALID_MEMORY_ID'); }
      return guarded(async () => {
        await verifyReferences(rest, userId, caseId, ops);
        return rows(await rest('POST', 'rpc/navigator_memory_apply', { p_user_id: userId, p_case_id: caseId, p_ops: payload })).map(memoryFrom);
      });
    },
    async remove(userId, id) {
      if (!UUID.test(id)) return 0;
      return guarded(() => forgetChain(rest, userId, id));
    },
    async removeAll(userId, caseId) {
      if (caseId && !UUID.test(caseId)) return 0;
      return guarded(async () => rows(await rest('DELETE', `navigator_memory?user_id=eq.${enc(userId)}&${caseFilter(caseId)}&select=id`, undefined, 'return=representation')).length);
    },
  };
}

/**
 * navigator_memory_forget_chain(p_user_id text, p_note_id uuid) returns integer: deletes the note and every version in
 * its correction chain for that owner, quotes included, and returns how many rows it deleted (0: no such note for that
 * owner). Service role only. Owner ids are Firebase uids (text), never cast to uuid.
 */
async function forgetChain(rest: RestCall, userId: string, noteId: string): Promise<number> {
  const out = await rest('POST', 'rpc/navigator_memory_forget_chain', { p_user_id: userId, p_note_id: noteId });
  const n = typeof out === 'string' && /^\d+$/.test(out) ? Number(out) : out;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 0) throw new MemoryUnavailableError();
  return n;
}

const deletedCount = async (rest: RestCall, filter: string) =>
  rows(await rest('DELETE', `navigator_memory?${filter}&select=id`, undefined, 'return=representation')).length;

/**
 * Source deletion: every version that came from this conversation, with its quoted words, is deleted before the
 * conversation is. Versions from other conversations in the same chain stay; no earlier version is restored.
 */
export function purgeSessionMemory(rest: RestCall, userId: string, sessionId: string): Promise<number> {
  if (!UUID.test(sessionId) || !userId) return Promise.resolve(0);
  return guarded(() => deletedCount(rest, `user_id=eq.${enc(userId)}&source_session_id=eq.${enc(sessionId)}`));
}

/** Case deletion: every note for this owner and case, all versions and quotes. */
export function purgeCaseMemory(rest: RestCall, userId: string, caseId: string): Promise<number> {
  if (!UUID.test(caseId) || !userId) return Promise.resolve(0);
  return guarded(() => deletedCount(rest, `user_id=eq.${enc(userId)}&case_id=eq.${enc(caseId)}`));
}

/** Account deletion: every note this owner has, in every case and in general notes. */
export function purgeAccountMemory(rest: RestCall, userId: string): Promise<number> {
  if (!userId) return Promise.resolve(0);
  return guarded(() => deletedCount(rest, `user_id=eq.${enc(userId)}`));
}

/**
 * Whether the verified uid owns this case (Case Workspace matter). An invited reviewer is not the owner, so the parent
 * memory routes never open a reviewed case's notes. A failed lookup throws: callers fail closed.
 */
export async function isCaseOwner(rest: RestCall, uid: string, caseId: string): Promise<boolean> {
  if (!uid || !UUID.test(caseId)) return false;
  const found = rows(await rest('GET',
    `navigator_matters?select=id,accounts!inner(firebase_uid)&id=eq.${enc(caseId)}&accounts.firebase_uid=eq.${enc(uid)}&accounts.status=eq.active&limit=2`));
  return found.length === 1;
}
