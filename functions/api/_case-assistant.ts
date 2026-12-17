/**
 * Case Assistant (POST /api/case-assistant): a general conversation for parents that answers from their own
 * analysed documents and the Ontario law library whenever a message touches them.
 *
 * Where the material comes from:
 *  - with a caseId, the case workspace: the analysis findings stored for the case (navigator_case_items) and the
 *    extracted text of documents kept in the case. The account must be signed in and own the case (OWNER
 *    membership, checked on the server); every read is also filtered by account_id;
 *  - the browser's own analysed documents and analysis results (sent in the request). They are the parent's own
 *    data, used only for this answer, never stored here.
 * The model sees only the best-matching passages and findings, numbered as sources. The reply is checked
 * afterwards (shared/caseAssistant.ts): unknown citations are removed and suggested workspace entries keep a
 * quotation only when it is in the cited source. Nothing is written to the case here; saving is a separate,
 * parent-confirmed request (POST /api/workspace/cases/:id/items).
 *
 * Law: the best-matching sections of the LEGAL_KB_DB law library (the same D1 knowledge base as /api/v2/legal-chat)
 * are added as "law" sources. Without the binding the assistant still answers, without law sources.
 *
 * Cost control, all on the server, the model chosen here and never by the browser:
 *  - the OPA Coach short-window limits (per IP and per signed-in account), as on /api/rag-query;
 *  - a daily message cap: signed-in accounts are counted in chatbot_usage_metrics (feature "case_assistant"), so the
 *    cap holds across every Cloudflare instance; guests are capped per IP on each instance. Each cap is set by an env
 *    variable, and 0 switches the assistant off for that group. If the count cannot be read, the same cap is applied
 *    per instance instead, so a database problem never removes the cap;
 *  - one usage row (tokens in and out) is written for every model reply, which is also what the cap counts.
 */
import { verifyFirebaseRequest } from './_auth-check';
import { aiErrorResponse } from './_express-port-auth';
import { createCloudflareGenerateFn, type ModelAdapterEnv } from './_analyzer-model-adapter';
import { rateLimitRetryAfter, rateLimitSubject, rateLimitedResponse } from './_rate-limit';
import { opaCoachLimits, type OpaCoachEnv } from './_opa-coach-limits';
import { CaseError, createRest, resolveActiveAccount, type CaseEnv, type Rest } from './_parent-cases';
import { requireOwnedMatter } from './_case-items';
import { pointDocumentKey, supabaseObjectStore, type ObjectStore } from './_case-documents';
import type { GenerateFn } from '../../api/services/analyzerSections';
import type { StoredReport } from './_case-assessment';
import { referenceOf } from '../../src/utils/caseWorkspace/caseSourcePacket';
import { loadKnowledgeBaseFromD1, type D1Like } from '../../shared/legal-intelligence/d1-kb';
import { qaScriptedGenerate, type QaScriptedEnv } from './_qa-scripted-model';
import {
  ASSISTANT_DISCLAIMER,
  ASSISTANT_LIMITS,
  buildAssistantContext,
  buildAssistantSystemPrompt,
  buildAssistantUserPrompt,
  looksLikeUnreadableText,
  parseAssistantReply,
  withDisclaimer,
  type AssistantDocument,
  type AssistantFinding,
  type AssistantLawSection,
  type HistoryTurn,
} from '../../shared/caseAssistant';

export type CaseAssistantEnv = CaseEnv & ModelAdapterEnv & OpaCoachEnv & QaScriptedEnv & {
  /** Messages per signed-in account per 24 hours. Default 50; 0 switches the assistant off for signed-in users. */
  CASE_ASSISTANT_DAILY_LIMIT?: string;
  /** Messages per visitor IP per 24 hours for people who are not signed in. Default 10; 0 means sign-in is required. */
  CASE_ASSISTANT_GUEST_DAILY_LIMIT?: string;
  /** The Ontario law library (d1/legal-kb). Optional: without it the assistant answers without law sources. */
  LEGAL_KB_DB?: D1Like;
};

export const CASE_ASSISTANT_FEATURE = 'case_assistant';
export const CASE_ASSISTANT_DAILY_DEFAULTS = { signedIn: 50, guest: 10 } as const;
const DAY_MS = 24 * 60 * 60_000;
const LAW_CACHE_MS = 10 * 60_000;

export const CASE_ASSISTANT_MODEL = 'claude-sonnet-5';
export const CASE_ASSISTANT_MAX_TOKENS = 2_500;
/** Case documents whose stored text is read per question. Bounded so one request stays small. */
export const CASE_TEXT_DOCUMENTS = 12;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DOC_KEY = /^doc-[0-9a-f]{8}$/;
const NO_STORE = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: NO_STORE });
const refuse = (status: number, code: string, error: string) => json({ code, error, retryable: false }, status);

export interface CaseAssistantDeps {
  fetcher?: typeof fetch;
  authenticate?: typeof verifyFirebaseRequest;
  generate?: GenerateFn;
  store?: ObjectStore;
  now?: () => number;
  /** Law library sections; defaults to reading LEGAL_KB_DB (cached per instance for 10 minutes). */
  loadLaw?: () => Promise<AssistantLawSection[]>;
}

/** Whole number 0..10000 from an env variable, or the fallback. */
function dailyLimit(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const t = raw.trim();
  if (!/^\d+$/.test(t)) return fallback;
  const n = Number(t);
  return n <= 10_000 ? n : fallback;
}

export function caseAssistantDailyLimits(env: Pick<CaseAssistantEnv, 'CASE_ASSISTANT_DAILY_LIMIT' | 'CASE_ASSISTANT_GUEST_DAILY_LIMIT'>) {
  return {
    signedIn: dailyLimit(env.CASE_ASSISTANT_DAILY_LIMIT, CASE_ASSISTANT_DAILY_DEFAULTS.signedIn),
    guest: dailyLimit(env.CASE_ASSISTANT_GUEST_DAILY_LIMIT, CASE_ASSISTANT_DAILY_DEFAULTS.guest),
  };
}

const dailyCapResponse = (signedIn: boolean) => json({
  code: 'ASSISTANT_DAILY_LIMIT',
  error: signedIn
    ? "You've reached today's message limit for the assistant. It resets within 24 hours. Your documents and case are not affected."
    : "You've reached today's message limit for visitors. Sign in to keep talking with the assistant, or come back tomorrow.",
  retryable: false,
}, 429);

/**
 * Counts this account's assistant replies in the last 24 hours. Returns null when the count cannot be read, so the
 * caller can fall back to the per-instance cap.
 */
export async function countRecentAssistantMessages(rest: Rest, uid: string, now: number, cap: number): Promise<number | null> {
  try {
    const since = new Date(now - DAY_MS).toISOString();
    const rows = await rest('GET', `chatbot_usage_metrics?select=id&user_id=eq.${encodeURIComponent(uid)}&feature=eq.${CASE_ASSISTANT_FEATURE}&created_at=gte.${encodeURIComponent(since)}&limit=${cap}`);
    return Array.isArray(rows) ? rows.length : null;
  } catch {
    return null;
  }
}

let lawCache: { at: number; rows: AssistantLawSection[] } | null = null;
export function resetLawCacheForTests(): void { lawCache = null; }

/** Reads the law library once per instance every 10 minutes. Returns [] when it is missing or unreadable. */
async function loadLawSections(env: CaseAssistantEnv, now: number): Promise<AssistantLawSection[]> {
  if (!env.LEGAL_KB_DB) return [];
  if (lawCache && now - lawCache.at < LAW_CACHE_MS) return lawCache.rows;
  try {
    const kb = await loadKnowledgeBaseFromD1(env.LEGAL_KB_DB);
    const rows = kb.rows
      .filter((r) => !r.superseded_date)
      .map((r) => ({ sectionNumber: r.section_number, title: r.title, text: r.text, authority: r.short_name || r.authority_title, url: r.source_url || null }));
    lawCache = { at: now, rows };
    return rows;
  } catch (e) {
    console.error('CASE_ASSISTANT_LAW_LOAD_FAILED', e instanceof Error ? e.name : 'unknown');
    return [];
  }
}

function text(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  const v = value.trim();
  return v.length > max ? v.slice(0, max) : v;
}

function readHistory(raw: unknown): HistoryTurn[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((h): h is { role: string; content: string } => !!h && typeof h === 'object' && typeof (h as any).content === 'string')
    .map((h) => ({ role: h.role === 'user' ? 'user' : 'assistant', content: text(h.content, ASSISTANT_LIMITS.historyTurnChars) }) as HistoryTurn)
    .filter((h) => h.content)
    .slice(-ASSISTANT_LIMITS.historyTurns);
}

/** Validates the browser's own documents. Returns a refusal response when a limit is exceeded. */
export function readDeviceDocuments(raw: unknown): AssistantDocument[] | Response {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) return refuse(400, 'INVALID_REQUEST', 'Documents must be a list.');
  if (raw.length > ASSISTANT_LIMITS.deviceDocuments) {
    return refuse(413, 'ASSISTANT_INPUT_TOO_LARGE', `The assistant reads up to ${ASSISTANT_LIMITS.deviceDocuments} documents at a time.`);
  }
  const docs: AssistantDocument[] = [];
  let total = 0;
  for (const d of raw) {
    if (!d || typeof d !== 'object') continue;
    const body = typeof (d as any).text === 'string' ? (d as any).text : '';
    if (body.length > ASSISTANT_LIMITS.documentChars) {
      return refuse(413, 'ASSISTANT_INPUT_TOO_LARGE', 'One document is too long for the assistant. Ask about a shorter document.');
    }
    total += body.length;
    const key = text((d as any).key, 20);
    const name = text((d as any).name, 255) || 'Untitled document';
    if (!DOC_KEY.test(key) || !body.trim() || looksLikeUnreadableText(body)) continue;
    docs.push({ key, name, text: body, origin: 'device' });
  }
  if (total > ASSISTANT_LIMITS.totalDocumentChars) {
    return refuse(413, 'ASSISTANT_INPUT_TOO_LARGE', 'Your documents together are too long for one question. Ask about fewer documents.');
  }
  return docs;
}

export function readDeviceFindings(raw: unknown): AssistantFinding[] {
  if (!Array.isArray(raw)) return [];
  const out: AssistantFinding[] = [];
  for (const f of raw.slice(0, ASSISTANT_LIMITS.deviceFindings)) {
    if (!f || typeof f !== 'object') continue;
    const r = f as Record<string, unknown>;
    const title = text(r.title, 300);
    const description = text(r.description, ASSISTANT_LIMITS.findingTextChars);
    if (!title && !description) continue;
    const documentKey = typeof r.documentKey === 'string' && DOC_KEY.test(r.documentKey) ? r.documentKey : null;
    const verified = r.verified === true;
    const quote = verified ? text(r.quote, 600) || null : null;
    out.push({
      id: `device-${out.length + 1}`,
      kind: text(r.kind, 40) || 'FINDING',
      title,
      description,
      quote,
      // A browser can claim verification, but only a quotation the server can see in the document's own text
      // counts as verified (checked in the handler).
      verified: verified && !!quote,
      page: Number.isSafeInteger(r.page) && (r.page as number) > 0 ? (r.page as number) : null,
      date: text(r.date, 100) || null,
      documentKey,
      documentName: text(r.documentName, 255) || null,
      origin: 'device',
    });
  }
  return out;
}

interface CaseMaterial { documents: AssistantDocument[]; findings: AssistantFinding[]; otherCaseKeys?: string[] }

/** Loads the case's findings and stored document text. Owner-checked and account-scoped. */
export async function loadCaseMaterial(rest: Rest, store: ObjectStore, uid: string, email: string | null, matterId: string): Promise<CaseMaterial> {
  const account = await resolveActiveAccount(rest, uid, email);
  await requireOwnedMatter(rest, account.id, matterId);
  const [itemRows, docRows] = await Promise.all([
    rest('GET', `navigator_case_items?select=id,kind,title,description,quote,verification,event_date,page_number,document_id,parent_note,parent_status&matter_id=eq.${matterId}&account_id=eq.${account.id}&order=created_at.asc&limit=1000`),
    rest('GET', `navigator_case_documents?select=id,filename,point_key,text_storage_path,created_at&matter_id=eq.${matterId}&account_id=eq.${account.id}&deleted_at=is.null&order=created_at.desc&limit=200`),
  ]);
  if (!Array.isArray(itemRows) || !Array.isArray(docRows)) throw new CaseError(503, 'CASE_DATABASE_UNAVAILABLE');
  // Files this account saved to its other cases. A file analysed on this device that belongs to another case is
  // kept out of this case's answers (see mergeMaterial).
  const otherRows = await rest('GET', `navigator_case_documents?select=point_key&account_id=eq.${account.id}&matter_id=neq.${matterId}&deleted_at=is.null&limit=1000`).catch(() => null);
  if (!Array.isArray(otherRows)) throw new CaseError(503, 'CASE_DATABASE_UNAVAILABLE');
  const ownKeys = new Set(docRows.map((d: any) => d.point_key).filter((k: unknown) => typeof k === 'string'));
  const otherCaseKeys = otherRows
    .map((d: any) => d.point_key)
    .filter((k: unknown): k is string => typeof k === 'string' && DOC_KEY.test(k) && !ownKeys.has(k));

  const nameByKey = new Map<string, string>();
  for (const d of docRows) if (typeof d.point_key === 'string' && DOC_KEY.test(d.point_key)) nameByKey.set(d.point_key, d.filename);

  const documents: AssistantDocument[] = [];
  // Records saved before point_key existed are keyed by their extracted text, the same way the analyzer keys them.
  const readable = docRows.filter((d: any) => d.text_storage_path).slice(0, CASE_TEXT_DOCUMENTS);
  const texts = await Promise.all(readable.map(async (d: any) => {
    try {
      const res = await store.get(String(d.text_storage_path));
      if (!res) return null;
      return await res.text();
    } catch {
      return null; // One unreadable copy must not stop the answer; its findings still count.
    }
  }));
  const keyById = new Map<string, string>();
  for (const d of docRows) if (typeof d.point_key === 'string' && DOC_KEY.test(d.point_key)) keyById.set(String(d.id), d.point_key);
  readable.forEach((d: any, i: number) => {
    const body = texts[i];
    if (!body || !body.trim()) return;
    const key = typeof d.point_key === 'string' && DOC_KEY.test(d.point_key) ? d.point_key : pointDocumentKey(body);
    keyById.set(String(d.id), key);
    if (!nameByKey.has(key)) nameByKey.set(key, d.filename);
    const text = body.length > ASSISTANT_LIMITS.documentChars ? body.slice(0, ASSISTANT_LIMITS.documentChars) : body;
    if (!documents.some((x) => x.key === key)) documents.push({ key, name: d.filename, text, origin: 'case' });
  });

  const findings: AssistantFinding[] = itemRows.map((r: any) => ({
    id: r.id,
    kind: r.kind,
    title: r.title,
    description: r.description,
    quote: r.quote ?? null,
    verified: r.verification === 'VERBATIM_IN_DOCUMENT' && !!r.quote,
    page: r.page_number ?? null,
    date: r.event_date ?? null,
    documentKey: typeof r.document_id === 'string' && DOC_KEY.test(r.document_id) ? r.document_id : null,
    documentName: (typeof r.document_id === 'string' && nameByKey.get(r.document_id)) || null,
    parentNote: r.parent_note ?? null,
    parentStatus: r.parent_status ?? null,
    origin: 'case',
  }));
  findings.push(...await savedAssessmentFindings(rest, account.id, matterId, keyById));
  return { documents, findings, otherCaseKeys };
}

/**
 * The points of the case's latest saved assessment, as findings the assistant can cite. Reading a saved report costs
 * nothing: no credit is reserved and no model is called for it. Points held back as unverified are left out, and a
 * quotation counts as the document's own words only when the report's check verified it.
 */
export async function savedAssessmentFindings(
  rest: Rest, accountId: string, matterId: string, keyById: Map<string, string>,
): Promise<AssistantFinding[]> {
  let rows: unknown;
  try {
    rows = await rest('GET',
      `navigator_case_assessments?select=report,status,updated_at&matter_id=eq.${matterId}&account_id=eq.${accountId}&status=in.(completed,generated)&order=updated_at.desc&limit=1`);
  } catch {
    return []; // The documents and saved points still answer; the saved report is extra.
  }
  const report = Array.isArray(rows) ? (rows[0] as { report?: StoredReport } | undefined)?.report : undefined;
  if (!report?.sections || !report.packet?.sources) return [];
  const byId = new Map(report.packet.sources.map((s) => [s.id, s]));
  const out: AssistantFinding[] = [];
  for (const [category, points] of Object.entries(report.sections)) {
    if (category === 'unverified_points' || !Array.isArray(points)) continue;
    for (const p of points) {
      const first = p.sources.map((id) => byId.get(id)).find(Boolean);
      const verifiedQuote = !!p.quote && (p.check ? p.check.status === 'verified' || p.check.status === 'relocated' : true);
      out.push({
        id: `assessment-${out.length + 1}`,
        kind: `ASSESSMENT_${category.toUpperCase()}`,
        title: `${ASSESSMENT_KIND_LABEL[category] ?? category}: ${p.text}`.slice(0, 300),
        description: [
          p.difference ? `${p.difference.label}: ${p.difference.explanation}.` : '',
          p.check?.status === 'partially_supported' && p.check.note ? p.check.note : '',
          ...(['supports', 'disputes', 'laterChanges'] as const).map((k) => {
            const list = (p[k] ?? []).map((id) => byId.get(id)).filter(Boolean);
            return list.length ? `${REVIEW_WORDS[k]}: ${list.map((s) => referenceOf(s!)).join('; ')}.` : '';
          }),
        ].filter(Boolean).join(' ').slice(0, ASSISTANT_LIMITS.findingTextChars),
        quote: verifiedQuote ? p.quote ?? null : null,
        verified: verifiedQuote,
        page: first?.page ?? null,
        date: null,
        documentKey: first ? keyById.get(first.documentId) ?? null : null,
        documentName: first?.document ?? null,
        origin: 'case',
      });
    }
  }
  return out;
}

const ASSESSMENT_KIND_LABEL: Record<string, string> = {
  allegations: 'Allegation', contradictions: 'Contradiction between documents', later_changes: 'Later change (not a contradiction)',
  other_differences: 'Difference (not a contradiction)', missing_evidence: 'Missing record', verified_facts: 'Stated in the document',
  rights_concerns: 'Possible rights concern', procedural_concerns: 'Possible procedural concern', court_orders: 'Court order',
  outstanding_requirements: 'Outstanding requirement', counsel_questions: 'Question for counsel', next_steps: 'Next step',
};
const REVIEW_WORDS = { supports: 'Supported by', disputes: 'Conflicts with', laterChanges: 'Changed later' } as const;

/**
 * Case material is the record. A browser document with the same key is not added twice, and the browser's
 * findings for a document the case already holds findings for are left out. Browser names fill in case
 * findings whose document has no stored original yet.
 */
export function mergeMaterial(caseMaterial: CaseMaterial, allDeviceDocs: AssistantDocument[], allDeviceFindings: AssistantFinding[]): CaseMaterial {
  // A device file already saved to another of the parent's cases stays with that case.
  const elsewhere = new Set(caseMaterial.otherCaseKeys ?? []);
  const deviceDocs = allDeviceDocs.filter((d) => !elsewhere.has(d.key));
  const deviceFindings = allDeviceFindings.filter((f) => !f.documentKey || !elsewhere.has(f.documentKey));
  const caseDocKeys = new Set(caseMaterial.documents.map((d) => d.key));
  const caseFindingKeys = new Set(caseMaterial.findings.map((f) => f.documentKey).filter(Boolean) as string[]);
  const documents = [...caseMaterial.documents, ...deviceDocs.filter((d) => !caseDocKeys.has(d.key))];
  const textByKey = new Map(documents.map((d) => [d.key, d.text]));
  const nameByKey = new Map(documents.map((d) => [d.key, d.name]));
  const findings = [
    ...caseMaterial.findings.map((f) => ({ ...f, documentName: f.documentName || (f.documentKey ? nameByKey.get(f.documentKey) ?? null : null) })),
    ...deviceFindings
      .filter((f) => !f.documentKey || !caseFindingKeys.has(f.documentKey))
      .map((f) => {
        // Keep a browser quotation as verified only when it is in the readable text of its document.
        const body = f.documentKey ? textByKey.get(f.documentKey) : undefined;
        const verified = !!(f.quote && body && body.includes(f.quote.trim()));
        return { ...f, verified, quote: verified ? f.quote : null };
      }),
  ];
  return { documents, findings };
}

export async function handleCaseAssistant(request: Request, env: CaseAssistantEnv, deps: CaseAssistantDeps = {}): Promise<Response> {
  const fetcher = deps.fetcher || fetch;
  let body: Record<string, unknown>;
  try {
    const parsed = await request.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('shape');
    body = parsed as Record<string, unknown>;
  } catch {
    return refuse(400, 'INVALID_REQUEST', 'A JSON request body is required.');
  }

  const query = text(body.query, ASSISTANT_LIMITS.queryChars + 1);
  if (!query) return refuse(400, 'INVALID_REQUEST', 'Please type a question.');
  if (query.length > ASSISTANT_LIMITS.queryChars) return refuse(413, 'ASSISTANT_INPUT_TOO_LARGE', 'Please shorten your question.');
  const caseId = body.caseId === undefined || body.caseId === null || body.caseId === '' ? null : String(body.caseId);
  if (caseId !== null && !UUID.test(caseId)) return refuse(404, 'CASE_NOT_FOUND', 'Case not found.');

  const deviceDocs = readDeviceDocuments(body.documents);
  if (deviceDocs instanceof Response) return deviceDocs;
  const deviceFindings = readDeviceFindings(body.findings);
  const history = readHistory(body.history);

  const auth = await (deps.authenticate || verifyFirebaseRequest)(request, env as never);
  if (caseId && auth.status !== 'verified') {
    return refuse(auth.status === 'denied' ? 401 : 503, 'SIGN_IN_REQUIRED', 'Sign in to use your case workspace with the assistant.');
  }

  const now = deps.now ? deps.now() : Date.now();
  const limits = opaCoachLimits(env);
  if (limits.enabled) {
    const ipRetry = rateLimitRetryAfter('opaIp', rateLimitSubject(request), limits.ip, now);
    if (ipRetry) return rateLimitedResponse(ipRetry);
    if (auth.status === 'verified') {
      const uidRetry = rateLimitRetryAfter('opaUid', rateLimitSubject(request, auth.uid), limits.uid, now);
      if (uidRetry) return rateLimitedResponse(uidRetry);
    }
  }

  // Daily cap. Checked before any case data is read or any model call is made.
  const daily = caseAssistantDailyLimits(env);
  const signedIn = auth.status === 'verified';
  const uid = signedIn ? auth.uid : null;
  let usageRest: Rest | null = null;
  if (uid) {
    if (daily.signedIn === 0) return dailyCapResponse(true);
    try { usageRest = createRest(env, fetcher); } catch { usageRest = null; }
    const used = usageRest ? await countRecentAssistantMessages(usageRest, uid, now, daily.signedIn) : null;
    if (used === null) {
      // The count could not be read: keep a cap anyway, per instance.
      if (rateLimitRetryAfter('caseAssistantDayFallback', rateLimitSubject(request, uid), { limit: daily.signedIn, windowMs: DAY_MS }, now)) return dailyCapResponse(true);
    } else if (used >= daily.signedIn) {
      return dailyCapResponse(true);
    }
  } else {
    if (daily.guest === 0) return refuse(401, 'SIGN_IN_REQUIRED', 'Please sign in to talk with the assistant.');
    if (rateLimitRetryAfter('caseAssistantGuestDay', rateLimitSubject(request), { limit: daily.guest, windowMs: DAY_MS }, now)) return dailyCapResponse(false);
  }

  let material: CaseMaterial = { documents: deviceDocs, findings: mergeMaterial({ documents: [], findings: [] }, deviceDocs, deviceFindings).findings };
  if (caseId && auth.status === 'verified') {
    try {
      const rest = createRest(env, fetcher);
      const store = deps.store || supabaseObjectStore(env, fetcher);
      material = mergeMaterial(await loadCaseMaterial(rest, store, auth.uid, auth.email, caseId), deviceDocs, deviceFindings);
    } catch (error) {
      if (error instanceof CaseError) {
        return json({ code: error.code, error: error.message === error.code ? 'Your case could not be read just now.' : error.message, retryable: error.status >= 500 }, error.status);
      }
      return json({ code: 'CASE_REQUEST_FAILED', error: 'Your case could not be read just now.', retryable: true }, 503);
    }
  }

  const law = await (deps.loadLaw ? deps.loadLaw().catch(() => []) : loadLawSections(env, now));
  const context = buildAssistantContext({ query, history, documents: material.documents, findings: material.findings, law });
  try {
    const generate = deps.generate || qaScriptedGenerate(env, request, 'assistant') || createCloudflareGenerateFn(env, fetcher);
    const result = await generate(
      {
        system: buildAssistantSystemPrompt(),
        messages: [{ role: 'user', content: [{ type: 'text', text: buildAssistantUserPrompt(query, history, context) }] }],
        max_tokens: CASE_ASSISTANT_MAX_TOKENS,
        timeoutMs: 55_000,
        allowTruncated: true,
      },
      CASE_ASSISTANT_MODEL,
    );
    if (uid && usageRest) {
      // Recorded for every reply: it is both the cost record and what the daily cap counts. A failed write is logged,
      // not shown to the parent; the per-instance fallback still caps them if the table stays unreachable.
      try {
        await usageRest('POST', 'chatbot_usage_metrics', [{
          user_id: uid,
          session_id: null,
          feature: CASE_ASSISTANT_FEATURE,
          input_tokens: result.usage?.input_tokens ?? 0,
          output_tokens: result.usage?.output_tokens ?? 0,
        }], 'return=minimal');
      } catch {
        console.error('CASE_ASSISTANT_USAGE_WRITE_FAILED');
      }
    }
    const parsed = parseAssistantReply(result.text || '', context.sources, material.documents);
    const cited = new Set(parsed.citedSourceIds);
    for (const s of parsed.suggestions) for (const id of s.sourceIds) cited.add(id);
    return json({
      answer: withDisclaimer(parsed.answer || 'I could not put an answer together just now. Please try asking again.'),
      sources: context.sources.filter((s) => cited.has(s.id)),
      suggestions: parsed.suggestions,
      grounded: context.grounded,
      documentCount: context.documentCount,
      findingCount: context.findingCount,
      caseId,
      disclaimer: ASSISTANT_DISCLAIMER,
    });
  } catch (error) {
    return aiErrorResponse(error);
  }
}
