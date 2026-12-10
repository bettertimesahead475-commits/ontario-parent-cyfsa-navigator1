/**
 * Supabase (PostgREST) adapters for the legal chat service.
 *
 * Both adapters receive a `rest` function and never read environment variables, so the database
 * target is chosen only by the route, and tests use a fake rest with no network.
 *
 * - createSupabaseChatbotStore: chatbot_sessions, chatbot_messages, chatbot_usage_metrics.
 *   These tables are in supabase/migrations_pending_approval/ and are NOT applied anywhere yet.
 * - createSupabaseCaseProvider: read-only. The matter query filters by the verified Firebase uid, so another
 *   account's matter is never returned. The service repeats the owner check. Extracted document text is read
 *   from the existing private object store (text_storage_path); analyzer findings come from navigator_case_items.
 */
import { flattenAssessment } from './case-analysis';
import type {
  AuthContext,
  CaseFinding,
  CaseSnapshot,
  ChatbotStore,
  ChatSessionRecord,
  FindingLabel,
  ReadOnlyCaseProvider,
} from './chat-service';

export type RestMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';
export type RestCall = (method: RestMethod, pathWithQuery: string, body?: unknown, prefer?: string) => Promise<any>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requireRows(value: unknown): Array<Record<string, any>> {
  if (!Array.isArray(value)) throw new Error('UNEXPECTED_DATABASE_RESPONSE');
  return value as Array<Record<string, any>>;
}

/**
 * Professional entitlement for one matter, checked for the named caller. The caller's uid must own the matter, which
 * is checked by the verified firebase_uid in the query, and that same account must hold exactly one active REVIEWER
 * membership on the matter. A failed or ambiguous lookup throws or returns false, so the caller fails closed.
 * A reviewer on another account never counts.
 */
export async function isCallerMatterReviewer(
  rest: RestCall,
  input: { uid: string; matterId: string; accountId: string },
): Promise<boolean> {
  if (!UUID.test(input.matterId) || !UUID.test(input.accountId) || !input.uid) return false;
  const matter = `id=eq.${encodeURIComponent(input.matterId)}&account_id=eq.${encodeURIComponent(input.accountId)}`;
  const owned = requireRows(
    await rest(
      'GET',
      `navigator_matters?select=id,accounts!inner(firebase_uid)&${matter}&accounts.firebase_uid=eq.${encodeURIComponent(input.uid)}&limit=2`,
    ),
  );
  if (owned.length !== 1) return false;
  const reviewers = requireRows(
    await rest(
      'GET',
      `navigator_matter_members?select=role&matter_id=eq.${encodeURIComponent(input.matterId)}` +
        `&account_id=eq.${encodeURIComponent(input.accountId)}&role=eq.REVIEWER&limit=2`,
    ),
  );
  return reviewers.length === 1;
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

    async getLatestGeneralAssistantContent(sessionId, userId) {
      if (!UUID.test(sessionId) || !userId) return null;
      const rows = requireRows(await rest('GET',
        `chatbot_messages?select=role,content&session_id=eq.${encodeURIComponent(sessionId)}&user_id=eq.${encodeURIComponent(userId)}&order=created_at.desc,id.desc&limit=1`));
      const row = rows[0];
      return row?.role === 'assistant' && typeof row.content === 'string' ? row.content : null;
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

/** Read-only object access. supabaseObjectStore(...).get in functions/api/_case-documents.ts satisfies this. */
export interface ObjectReader {
  get(key: string): Promise<Response | null>;
}

export const MAX_CASE_TEXT_CHARS = 200_000;
export const MAX_CASE_DOCUMENTS = 50;
export const MAX_CASE_FINDINGS = 200;
const MAX_SUMMARY_CHARS = 500;

/**
 * Labels a stored analyzer finding. The label says how the assistant may use it:
 *  - a parent's own note is PARENT_NOTE;
 *  - a finding recorded as an allegation is ALLEGATION, even if its quote is verbatim;
 *  - only a quote that was verified against the document is ORIGINAL_EVIDENCE;
 *  - everything else is an analyzer assertion, AI_INTERPRETATION.
 * Judicial findings are not stored in navigator_case_items and cannot be produced here.
 */
export function labelFinding(row: { kind?: unknown; verification?: unknown; parent_note?: unknown }): FindingLabel {
  if (typeof row.parent_note === 'string' && row.parent_note.trim()) return 'PARENT_NOTE';
  if (row.kind === 'ALLEGATION') return 'ALLEGATION';
  if (row.verification === 'VERBATIM_IN_DOCUMENT') return 'ORIGINAL_EVIDENCE';
  return 'AI_INTERPRETATION';
}

function analysisModeOf(value: unknown): 'basic' | 'deep' | null {
  return value === 'basic' || value === 'deep' ? value : null;
}

/**
 * Case reader: owner-filtered matter lookup, then the case's own documents (extracted text from
 * object storage, capped) and its analyzer findings with labels. Nothing is written.
 * The objects argument is optional. Without it, documentText is null and only findings are returned.
 */
export function createSupabaseCaseProvider(rest: RestCall, objects?: ObjectReader): ReadOnlyCaseProvider {
  return {
    async getCase(caseId: string, auth: AuthContext): Promise<CaseSnapshot | null> {
      if (!UUID.test(caseId) || !auth.uid) return null;
      // Embedded join to accounts, filtered by the verified uid and an active account in the same query.
      let matters = requireRows(
        await rest(
          'GET',
          `navigator_matters?select=id,account_id,accounts!inner(firebase_uid)&id=eq.${encodeURIComponent(caseId)}` +
            `&accounts.firebase_uid=eq.${encodeURIComponent(auth.uid)}&accounts.status=eq.active&limit=1`,
        ),
      );
      let accessedAs: 'OWNER' | 'INVITED_REVIEWER' = 'OWNER';
      if (matters.length === 0) {
        // Not the owner. An invited reviewer may read the case, only while its accepted grant still holds (checked now).
        const candidate = requireRows(
          await rest('GET', `navigator_matters?select=id,account_id,accounts!inner(firebase_uid)&id=eq.${encodeURIComponent(caseId)}&limit=2`),
        );
        if (candidate.length !== 1) return null;
        if (!(await isInvitedMatterReviewer(rest, { uid: auth.uid, matterId: String(candidate[0].id) }))) return null;
        matters = candidate;
        accessedAs = 'INVITED_REVIEWER';
      }
      if (matters.length !== 1) return null;
      const owner = matters[0].accounts?.firebase_uid;
      const accountId = matters[0].account_id;
      if (typeof owner !== 'string' || typeof accountId !== 'string' || !UUID.test(accountId)) return null;
      const matterId = String(matters[0].id);
      const scope = `matter_id=eq.${encodeURIComponent(matterId)}&account_id=eq.${encodeURIComponent(accountId)}`;

      let documentText: string | null = null;
      if (objects) {
        const docs = requireRows(
          await rest('GET', `navigator_case_documents?select=id,filename,text_storage_path&${scope}&deleted_at=is.null&order=created_at.asc&limit=${MAX_CASE_DOCUMENTS}`),
        );
        const parts: string[] = [];
        let used = 0;
        for (const doc of docs) {
          if (typeof doc.text_storage_path !== 'string' || !doc.text_storage_path) continue;
          const res = await objects.get(doc.text_storage_path);
          if (!res) continue;
          const text = await res.text();
          const block = `[Document: ${String(doc.filename).slice(0, 200)}]\n${text}`;
          if (used + block.length > MAX_CASE_TEXT_CHARS) break;
          parts.push(block);
          used += block.length;
        }
        documentText = parts.length ? parts.join('\n\n') : null;
      }

      const items = requireRows(
        await rest(
          'GET',
          `navigator_case_items?select=id,kind,title,description,quote,verification,page_number,paragraph_number,start_offset,end_offset,analysis_mode,document_id,parent_note,event_date&${scope}&order=created_at.asc&limit=${MAX_CASE_FINDINGS}`,
        ),
      );
      const analyzerFindings: CaseFinding[] = items.map((row) => ({
        id: String(row.id),
        summary: `${String(row.title ?? '')}: ${String(row.description ?? '')}`.slice(0, MAX_SUMMARY_CHARS),
        label: labelFinding(row),
        analysisMode: analysisModeOf(row.analysis_mode),
        documentId: typeof row.document_id === 'string' ? row.document_id : null,
        pageNumber: typeof row.page_number === 'number' ? row.page_number : null,
        paragraphNumber: typeof row.paragraph_number === 'number' ? row.paragraph_number : null,
        startOffset: typeof row.start_offset === 'number' ? row.start_offset : null,
        endOffset: typeof row.end_offset === 'number' ? row.end_offset : null,
        quote: typeof row.quote === 'string' ? row.quote : null,
        eventDate: typeof row.event_date === 'string' ? row.event_date : null,
        origin: 'analysis_item',
      }));

      // The saved final assessment: its points keep their basis (allegation, verified, judicial and so on).
      // Only a completed or generated report is read, the same as the parent's saved-report view.
      const assessments = requireRows(
        await rest(
          'GET',
          `navigator_case_assessments?select=report&matter_id=eq.${encodeURIComponent(matterId)}&account_id=eq.${encodeURIComponent(accountId)}&status=in.(completed,generated)&order=updated_at.desc&limit=1`,
        ),
      );
      const report = assessments[0]?.report as { sections?: unknown; lawyerCaseBrief?: unknown } | null | undefined;
      if (report?.sections) analyzerFindings.push(...flattenAssessment(report.sections, MAX_CASE_FINDINGS));

      // Lawyer Case Brief: professional material. The assistant reads it only when the named caller owns the matter AND
      // that account holds an active REVIEWER membership on it (isCallerMatterReviewer). A failed lookup throws.
      if (Array.isArray(report?.lawyerCaseBrief) && report.lawyerCaseBrief.length > 0) {
        if (await isCallerMatterReviewer(rest, { uid: auth.uid, matterId, accountId })) {
          const briefLines = report.lawyerCaseBrief.filter((x): x is string => typeof x === 'string').slice(0, 50);
          briefLines.forEach((text, i) => {
            analyzerFindings.push({
              id: `lawyer-brief-${i + 1}`,
              summary: `[Lawyer Case Brief] ${text}`.slice(0, MAX_SUMMARY_CHARS),
              label: 'AI_INTERPRETATION',
              analysisMode: null,
              documentId: null,
              pageNumber: null,
              quote: null,
              eventDate: null,
              origin: 'lawyer_case_brief',
            });
          });
        }
      }

      return { id: matterId, ownerId: owner, documentText, analyzerFindings, accessedAs };
    },
  };
}

/**
 * Professional entitlement for an INVITED reviewer. True only when all three hold, checked on every request:
 *   1. the verified uid maps to exactly one active account (the caller's own),
 *   2. that account holds exactly one REVIEWER membership on the matter, and
 *   3. an ACCEPTED, unrevoked matter grant was accepted by that same account for that matter.
 * The owner-path check (isCallerMatterReviewer) is unchanged and is used by the Lawyer Case Brief. Any failed,
 * ambiguous or missing answer returns false, so the caller fails closed.
 */
export async function isInvitedMatterReviewer(
  rest: RestCall,
  input: { uid: string; matterId: string },
): Promise<boolean> {
  if (!UUID.test(input.matterId) || !input.uid) return false;
  const accounts = requireRows(
    await rest('GET', `accounts?select=id,status&firebase_uid=eq.${encodeURIComponent(input.uid)}&limit=2`),
  );
  if (accounts.length !== 1 || accounts[0].status !== 'active' || typeof accounts[0].id !== 'string') return false;
  const accountId = accounts[0].id as string;
  if (!UUID.test(accountId)) return false;
  const reviewers = requireRows(
    await rest('GET',
      `navigator_matter_members?select=role&matter_id=eq.${encodeURIComponent(input.matterId)}` +
      `&account_id=eq.${encodeURIComponent(accountId)}&role=eq.REVIEWER&limit=2`),
  );
  if (reviewers.length !== 1) return false;
  const grants = requireRows(
    await rest('GET',
      `navigator_matter_access_grants?select=id&matter_id=eq.${encodeURIComponent(input.matterId)}` +
      `&accepted_by_account_id=eq.${encodeURIComponent(accountId)}&status=eq.ACCEPTED&revoked_at=is.null&limit=2`),
  );
  return grants.length >= 1;
}
