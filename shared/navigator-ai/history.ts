/**
 * Conversation history for the Navigator assistant: titles, search, and turning stored rows (Navigator or the earlier
 * legal chat) into messages the chat can show and continue. Every query is owner-scoped (user_id = verified uid).
 */
import { historyContent, MAX_TITLE_CHARS, type SessionSummary, type StoredMessage } from '../legal-intelligence/chat-history';
import type { RestCall } from '../legal-intelligence/supabase-chat-adapters';
import type { SourceRef } from './context';
import { SUPERSEDED_MODE, turnText } from './orchestrator';
import { trimEndChars } from './memory-understanding';

export interface HistoryMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  sources: SourceRef[];
  incomplete: boolean;
  createdAt: string;
  /** Saved by the earlier legal chat; shown as text. */
  legacy: boolean;
}

const LEAD_IN = /^(?:(?:hi|hello|hey|ok(?:ay)?|so|um|uh|please|thanks|thank you)[,!.]?\s+)+/i;

/** A short, readable title from the first message: no greeting, first sentence, cut at a word boundary. */
export function titleFromMessage(text: string): string {
  const clean = text.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().replace(LEAD_IN, '');
  const sentence = /^(.{12,}?[.?!])(?:\s|$)/.exec(clean)?.[1] ?? clean;
  let title = trimEndChars(sentence, '.!');
  if (Array.from(title).length > MAX_TITLE_CHARS) {
    const cut = Array.from(title).slice(0, MAX_TITLE_CHARS - 1).join('');
    title = `${trimEndChars(cut.slice(0, cut.lastIndexOf(' ') > 20 ? cut.lastIndexOf(' ') : cut.length), ',;: \t')}…`;
  }
  return title ? title.charAt(0).toUpperCase() + title.slice(1) : 'New conversation';
}

function sourcesOf(content: string): { sources: SourceRef[]; incomplete: boolean; navigator: boolean } {
  try {
    const saved = JSON.parse(content);
    if (saved && saved.navigator === 1) {
      const sources = Array.isArray(saved.sources) ? saved.sources.filter((s: unknown): s is SourceRef => Boolean(s && typeof (s as SourceRef).label === 'string' && typeof (s as SourceRef).citation === 'string')) : [];
      return { sources, incomplete: saved.incomplete === true, navigator: true };
    }
  } catch { /* plain text */ }
  return { sources: [], incomplete: false, navigator: false };
}

/** Visible turns in order: replaced (regenerated or edited) turns are left out. */
export function toHistoryMessages(stored: readonly StoredMessage[]): HistoryMessage[] {
  const out: HistoryMessage[] = [];
  for (const m of stored) {
    if (m.mode === SUPERSEDED_MODE || (m.role !== 'user' && m.role !== 'assistant')) continue;
    const meta = m.role === 'assistant' ? sourcesOf(m.content) : { sources: [], incomplete: false, navigator: true };
    const text = turnText({ id: m.id, role: m.role, mode: m.mode, content: m.content });
    if (!text.trim()) continue;
    out.push({ id: m.id, role: m.role, text, sources: meta.sources, incomplete: meta.incomplete, createdAt: m.createdAt, legacy: m.role === 'assistant' && !meta.navigator });
  }
  return out;
}

const enc = encodeURIComponent;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MAX_SEARCH_CHARS = 100;

/** PostgREST pattern-safe search text, or null when too short to search. */
export function searchTerm(raw: string | null): string | null {
  const q = (raw ?? '').replace(/[*%_,()"'\\:]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_SEARCH_CHARS);
  return q.length >= 2 ? q : null;
}

function rows(value: unknown): Array<Record<string, any>> {
  if (!Array.isArray(value)) throw new Error('UNEXPECTED_DATABASE_RESPONSE');
  return value as Array<Record<string, any>>;
}

const summary = (r: Record<string, any>): SessionSummary => ({ id: String(r.id), title: r.title ?? null, caseId: r.case_id ?? null, updatedAt: String(r.updated_at) });

/** Conversations whose title or visible messages contain the text, newest first. */
export async function searchSessions(rest: RestCall, uid: string, q: string, limit = 50): Promise<SessionSummary[]> {
  const pattern = enc(`*${q}*`);
  const byTitle = rows(await rest('GET', `chatbot_sessions?select=id,title,case_id,updated_at&user_id=eq.${enc(uid)}&title=ilike.${pattern}&order=updated_at.desc&limit=${limit}`));
  const hits = rows(await rest('GET', `chatbot_messages?select=session_id,role,mode,content&user_id=eq.${enc(uid)}&content=ilike.${pattern}&or=(mode.is.null,mode.neq.${enc(`"${SUPERSEDED_MODE}"`)})&order=created_at.desc&limit=200`));
  // Saved answers are JSON; match the words the parent saw, not field names.
  const needle = q.toLowerCase();
  const visible = hits.filter((h) => turnText({ id: '', role: String(h.role), mode: h.mode ?? null, content: String(h.content ?? '') }).toLowerCase().includes(needle));
  const known = new Set(byTitle.map((r) => String(r.id)));
  const extra = [...new Set(visible.map((h) => String(h.session_id)))].filter((id) => UUID.test(id) && !known.has(id)).slice(0, limit);
  const byContent = extra.length
    ? rows(await rest('GET', `chatbot_sessions?select=id,title,case_id,updated_at&user_id=eq.${enc(uid)}&id=in.(${extra.map(enc).join(',')})&limit=${limit}`))
    : [];
  return [...byTitle, ...byContent].map(summary).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, limit);
}

export type SessionGroup = { label: string; items: SessionSummary[] };

/** Today, Yesterday, Previous 7 days, Previous 30 days, then by month — in the viewer's local time. */
export function groupSessions(sessions: readonly SessionSummary[], now: Date = new Date()): SessionGroup[] {
  const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const today = startOfDay(now);
  const DAY = 86_400_000;
  const groups = new Map<string, SessionSummary[]>();
  const sorted = [...sessions].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  for (const s of sorted) {
    const at = new Date(s.updatedAt);
    const day = Number.isNaN(at.getTime()) ? 0 : startOfDay(at);
    const label = day >= today ? 'Today'
      : day >= today - DAY ? 'Yesterday'
      : day >= today - 7 * DAY ? 'Previous 7 days'
      : day >= today - 30 * DAY ? 'Previous 30 days'
      : day === 0 ? 'Older'
      : at.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
    groups.set(label, [...(groups.get(label) ?? []), s]);
  }
  return [...groups.entries()].map(([label, items]) => ({ label, items }));
}

export const MAX_RESTORED_MESSAGES = 500;

/** One conversation with its most recent messages (oldest first), or null when this owner has no such conversation. */
export async function getConversation(rest: RestCall, uid: string, sessionId: string): Promise<{ session: SessionSummary; messages: HistoryMessage[]; truncated: boolean } | null> {
  if (!UUID.test(sessionId)) return null;
  const found = rows(await rest('GET', `chatbot_sessions?select=id,title,case_id,updated_at&id=eq.${enc(sessionId)}&user_id=eq.${enc(uid)}&limit=2`));
  if (found.length !== 1) return null;
  // Newest first, so a long conversation shows (and edits) its real latest turns.
  const recent = rows(await rest('GET', `chatbot_messages?select=id,role,mode,content,created_at,prompt_injection_detected&session_id=eq.${enc(sessionId)}&user_id=eq.${enc(uid)}&order=created_at.desc,id.desc&limit=${MAX_RESTORED_MESSAGES + 1}`));
  const truncated = recent.length > MAX_RESTORED_MESSAGES;
  const stored: StoredMessage[] = recent.slice(0, MAX_RESTORED_MESSAGES).reverse().map((m) => ({
    id: String(m.id), role: String(m.role), mode: m.mode ?? null, content: historyContent(String(m.role), m.content),
    createdAt: String(m.created_at), promptInjectionDetected: m.prompt_injection_detected === true,
  }));
  return { session: summary(found[0]), messages: toHistoryMessages(stored), truncated };
}
