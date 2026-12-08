/**
 * Supabase adapters for the Navigator assistant. Every query is filtered by user_id = the verified Firebase uid.
 * Conversation rows use the existing chatbot tables. Memory uses navigator_memory, which exists only after
 * supabase/migrations_pending_approval/create_navigator_memory.sql is approved and applied.
 */
import { createSupabaseChatbotStore, type RestCall } from '../legal-intelligence/supabase-chat-adapters';
import { isMemoryKind, MAX_MEMORY_ITEMS, type MemoryItem, type MemoryStore } from './memory';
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
  return {
    id: String(r.id),
    userId: String(r.user_id),
    caseId: r.case_id ? String(r.case_id) : null,
    kind: isMemoryKind(r.kind) ? r.kind : 'fact',
    content: String(r.content),
    source: r.source === 'user_edited' ? 'user_edited' : 'user_stated',
    sourceSessionId: r.source_session_id ? String(r.source_session_id) : null,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

const caseFilter = (caseId: string | null) => (caseId ? `case_id=eq.${enc(caseId)}` : 'case_id=is.null');
const SELECT = 'select=id,user_id,case_id,kind,content,source,source_session_id,created_at,updated_at';

export function createSupabaseMemoryStore(rest: RestCall): MemoryStore {
  return {
    async list(userId, caseId) {
      if (caseId && !UUID.test(caseId)) return [];
      return rows(await rest('GET', `navigator_memory?${SELECT}&user_id=eq.${enc(userId)}&${caseFilter(caseId)}&order=created_at.asc&limit=${MAX_MEMORY_ITEMS}`)).map(memoryFrom);
    },
    async add({ userId, caseId, kind, content, sourceSessionId }) {
      if (caseId && !UUID.test(caseId)) throw new Error('INVALID_CASE');
      const existing = rows(await rest('GET', `navigator_memory?${SELECT}&user_id=eq.${enc(userId)}&${caseFilter(caseId)}&content=eq.${enc(content)}&limit=1`));
      if (existing.length) return memoryFrom(existing[0]);
      const created = rows(await rest('POST', `navigator_memory?${SELECT}`, [{
        user_id: userId, case_id: caseId, kind, content, source: 'user_stated', source_session_id: sourceSessionId && UUID.test(sourceSessionId) ? sourceSessionId : null,
      }], 'return=representation'));
      if (created.length !== 1) throw new Error('MEMORY_NOT_CREATED');
      return memoryFrom(created[0]);
    },
    async update(userId, id, patch) {
      if (!UUID.test(id)) return null;
      const body: Record<string, string> = { source: 'user_edited', updated_at: new Date().toISOString() };
      if (patch.content !== undefined) body.content = patch.content;
      if (patch.kind !== undefined) body.kind = patch.kind;
      const out = rows(await rest('PATCH', `navigator_memory?id=eq.${enc(id)}&user_id=eq.${enc(userId)}&${SELECT}`, body, 'return=representation'));
      return out.length === 1 ? memoryFrom(out[0]) : null;
    },
    async remove(userId, id) {
      if (!UUID.test(id)) return false;
      const out = rows(await rest('DELETE', `navigator_memory?id=eq.${enc(id)}&user_id=eq.${enc(userId)}&select=id`, undefined, 'return=representation'));
      return out.length === 1;
    },
    async removeAll(userId, caseId) {
      if (caseId && !UUID.test(caseId)) return 0;
      const out = rows(await rest('DELETE', `navigator_memory?user_id=eq.${enc(userId)}&${caseFilter(caseId)}&select=id`, undefined, 'return=representation'));
      return out.length;
    },
  };
}
