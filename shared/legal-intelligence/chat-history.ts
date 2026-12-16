/**
 * Owner-scoped chatbot history: list, read, rename and delete. Every query carries user_id = the verified Firebase
 * uid, so a caller can only ever touch its own sessions and messages, even if a session id is guessed.
 * Uses the same RestCall port as supabase-chat-adapters.ts. No new tables: chatbot_sessions and chatbot_messages.
 */
import type { RestCall } from './supabase-chat-adapters';

export const MAX_TITLE_CHARS = 60;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface SessionSummary { id: string; title: string | null; caseId: string | null; updatedAt: string }
export interface StoredMessage { id: string; role: string; mode: string | null; content: string; createdAt: string; promptInjectionDetected: boolean }

function rows(value: unknown): Array<Record<string, any>> {
  if (!Array.isArray(value)) throw new Error('UNEXPECTED_DATABASE_RESPONSE');
  return value as Array<Record<string, any>>;
}

const enc = encodeURIComponent;

export function historyContent(role: string, value: unknown): string {
  const content = String(value);
  if (role !== 'assistant') return content;
  try {
    const saved = JSON.parse(content);
    if (saved?.analysis && typeof saved.analysis === 'object' && !Array.isArray(saved.analysis)) {
      delete saved.analysis.professional_legal_view;
      delete saved.reviewed_general;
      return JSON.stringify(saved);
    }
  } catch { /* Legacy plain-text messages are displayed as text. */ }
  return content;
}

export async function listSessions(rest: RestCall, uid: string, limit = 50): Promise<SessionSummary[]> {
  const out = rows(await rest('GET',
    `chatbot_sessions?select=id,title,case_id,updated_at&user_id=eq.${enc(uid)}&order=updated_at.desc&limit=${Math.min(limit, 100)}`));
  return out.map((r) => ({ id: String(r.id), title: r.title ?? null, caseId: r.case_id ?? null, updatedAt: String(r.updated_at) }));
}

/** Returns the session and its messages, or null when the session does not exist for this owner. */
export async function getSessionWithMessages(rest: RestCall, uid: string, sessionId: string):
  Promise<{ session: SessionSummary; messages: StoredMessage[] } | null> {
  if (!UUID.test(sessionId)) return null;
  const found = rows(await rest('GET',
    `chatbot_sessions?select=id,title,case_id,updated_at&id=eq.${enc(sessionId)}&user_id=eq.${enc(uid)}&limit=2`));
  if (found.length !== 1) return null;
  const messages = rows(await rest('GET',
    `chatbot_messages?select=id,role,mode,content,created_at,prompt_injection_detected&session_id=eq.${enc(sessionId)}&user_id=eq.${enc(uid)}&order=created_at.asc&limit=500`));
  return {
    session: { id: String(found[0].id), title: found[0].title ?? null, caseId: found[0].case_id ?? null, updatedAt: String(found[0].updated_at) },
    messages: messages.map((m) => ({
      id: String(m.id), role: String(m.role), mode: m.mode ?? null, content: historyContent(String(m.role), m.content),
      createdAt: String(m.created_at), promptInjectionDetected: m.prompt_injection_detected === true,
    })),
  };
}

/** Renames a session the caller owns. Returns false when no such session exists for this owner. */
export async function renameSession(rest: RestCall, uid: string, sessionId: string, title: string): Promise<boolean> {
  if (!UUID.test(sessionId)) return false;
  const clean = Array.from(title.replace(/[\u0000-\u001f\u007f]/g, ' ').trim()).slice(0, MAX_TITLE_CHARS).join('');
  if (!clean) throw new Error('EMPTY_TITLE');
  const updated = rows(await rest('PATCH',
    `chatbot_sessions?id=eq.${enc(sessionId)}&user_id=eq.${enc(uid)}&select=id`,
    { title: clean, updated_at: new Date().toISOString() }, 'return=representation'));
  return updated.length === 1;
}

/** Deletes a session the caller owns; its messages go with it (ON DELETE CASCADE). */
export async function deleteSession(rest: RestCall, uid: string, sessionId: string): Promise<boolean> {
  if (!UUID.test(sessionId)) return false;
  const removed = rows(await rest('DELETE',
    `chatbot_sessions?id=eq.${enc(sessionId)}&user_id=eq.${enc(uid)}&select=id`, undefined, 'return=representation'));
  return removed.length === 1;
}
