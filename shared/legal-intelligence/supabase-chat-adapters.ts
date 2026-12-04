/**
 * Supabase (PostgREST) adapters for the legal chat service.
 *
 * Both adapters receive a `rest` function and never read environment variables, so the database
 * target is chosen only by the route, and tests use a fake rest with no network.
 *
 * - createSupabaseChatbotStore: chatbot_sessions, chatbot_messages, chatbot_usage_metrics.
 *   These tables are in supabase/migrations_pending_approval/ and are NOT applied anywhere yet.
 * - createSupabaseCaseProvider: read-only. The query itself filters by the verified Firebase uid,
 *   so another account's matter is never returned. The service repeats the owner check.
 *
 * Case document text is stored in object storage (text_storage_path), not in the database. This
 * adapter therefore returns documentText null and no analyzer findings until a storage reader exists.
 */
import type { AuthContext, CaseSnapshot, ChatbotStore, ChatSessionRecord, ReadOnlyCaseProvider } from './chat-service';

export type RestMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';
export type RestCall = (method: RestMethod, pathWithQuery: string, body?: unknown, prefer?: string) => Promise<any>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requireRows(value: unknown): Array<Record<string, any>> {
  if (!Array.isArray(value)) throw new Error('UNEXPECTED_DATABASE_RESPONSE');
  return value as Array<Record<string, any>>;
}

function sessionFrom(row: Record<string, any>): ChatSessionRecord {
  return { id: String(row.id), userId: String(row.user_id), caseId: row.case_id ? String(row.case_id) : null };
}

export function createSupabaseChatbotStore(rest: RestCall): ChatbotStore {
  return {
    async getSession(sessionId) {
      if (!UUID.test(sessionId)) return null;
      const rows = requireRows(await rest('GET', `chatbot_sessions?select=id,user_id,case_id&id=eq.${encodeURIComponent(sessionId)}&limit=1`));
      return rows.length === 1 ? sessionFrom(rows[0]) : null;
    },

    async createSession({ userId, caseId, title }) {
      const rows = requireRows(
        await rest('POST', 'chatbot_sessions?select=id,user_id,case_id', [{ user_id: userId, case_id: caseId, title }], 'return=representation'),
      );
      if (rows.length !== 1) throw new Error('SESSION_NOT_CREATED');
      return sessionFrom(rows[0]);
    },

    async appendMessage({ sessionId, userId, role, mode, content, promptInjectionDetected }) {
      await rest(
        'POST',
        'chatbot_messages',
        [{ session_id: sessionId, user_id: userId, role, mode, content, prompt_injection_detected: promptInjectionDetected }],
        'return=minimal',
      );
    },

    async recordUsage({ userId, sessionId, feature, inputTokens, outputTokens }) {
      await rest(
        'POST',
        'chatbot_usage_metrics',
        [{ user_id: userId, session_id: sessionId, feature, input_tokens: inputTokens, output_tokens: outputTokens }],
        'return=minimal',
      );
    },
  };
}

export function createSupabaseCaseProvider(rest: RestCall): ReadOnlyCaseProvider {
  return {
    async getCase(caseId: string, auth: AuthContext): Promise<CaseSnapshot | null> {
      if (!UUID.test(caseId) || !auth.uid) return null;
      // Embedded join to accounts, filtered by the verified uid in the same query.
      const rows = requireRows(
        await rest(
          'GET',
          `navigator_matters?select=id,accounts!inner(firebase_uid)&id=eq.${encodeURIComponent(caseId)}` +
            `&accounts.firebase_uid=eq.${encodeURIComponent(auth.uid)}&limit=1`,
        ),
      );
      if (rows.length !== 1) return null;
      const owner = rows[0].accounts?.firebase_uid;
      if (typeof owner !== 'string') return null;
      return { id: String(rows[0].id), ownerId: owner, documentText: null, analyzerFindings: [] };
    },
  };
}
