/**
 * Supabase adapters for the Navigator assistant. Every query is filtered by user_id = the verified Firebase uid.
 * Conversation rows use the existing chatbot tables. Memory uses navigator_memory, which exists only after
 * supabase/migrations_pending_approval/create_navigator_memory.sql is approved and applied.
 */
import { createSupabaseChatbotStore, type RestCall } from '../legal-intelligence/supabase-chat-adapters';
import {
  correctionChain, isMemoryAssertion, isMemoryCategory, isMemoryVerification, MAX_MEMORY_ITEMS, MemoryConflictError, withLiveConflicts,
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

export function createSupabaseMemoryStore(rest: RestCall): MemoryStore {
  const listAll = async (userId: string, caseId: string | null, history: boolean) =>
    rows(await rest('GET', `navigator_memory?${SELECT}&user_id=eq.${enc(userId)}&${caseFilter(caseId)}${history ? '' : '&status=eq.active'}&order=created_at.asc&limit=${history ? MAX_MEMORY_ITEMS * 3 : MAX_MEMORY_ITEMS}`)).map(memoryFrom);
  return {
    async list(userId, caseId, options) {
      if (caseId && !UUID.test(caseId)) return [];
      return withLiveConflicts(await listAll(userId, caseId, options?.includeHistory === true));
    },
    async apply(userId, caseId, ops) {
      if (caseId && !UUID.test(caseId)) throw new Error('INVALID_CASE');
      if (!ops.length) return [];
      let out: unknown;
      try {
        out = await rest('POST', 'rpc/navigator_memory_apply', { p_user_id: userId, p_case_id: caseId, p_ops: opsForDatabase(ops) });
      } catch (e) {
        // PostgREST answers 4xx for MEMORY_CONFLICT; the caller re-reads and retries once, so any write failure maps here.
        if (e instanceof Error && e.message === 'INVALID_MEMORY_ID') throw e;
        throw new MemoryConflictError();
      }
      return rows(out).map(memoryFrom);
    },
    async remove(userId, id) {
      if (!UUID.test(id)) return false;
      const found = rows(await rest('GET', `navigator_memory?select=id,case_id&id=eq.${enc(id)}&user_id=eq.${enc(userId)}&limit=1`));
      if (found.length !== 1) return false;
      const chain = correctionChain(await listAll(userId, found[0].case_id ? String(found[0].case_id) : null, true), id).filter((x) => UUID.test(x));
      const out = rows(await rest('DELETE', `navigator_memory?id=in.(${chain.map(enc).join(',')})&user_id=eq.${enc(userId)}&select=id`, undefined, 'return=representation'));
      return out.length >= 1;
    },
    async removeAll(userId, caseId) {
      if (caseId && !UUID.test(caseId)) return 0;
      const out = rows(await rest('DELETE', `navigator_memory?user_id=eq.${enc(userId)}&${caseFilter(caseId)}&select=id`, undefined, 'return=representation'));
      return out.length;
    },
  };
}
