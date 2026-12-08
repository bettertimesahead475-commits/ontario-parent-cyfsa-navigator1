import { eligibleSections } from './retrieval';
/**
 * Feature-flagged legal chat service (POST /api/v2/legal-chat).
 *
 * Pure orchestration with injected dependencies, so it can be tested without Cloudflare, Firebase or
 * Supabase. The route wrapper supplies the verified Firebase uid, the real case adapter and the store.
 *
 * Trust rules:
 *  - the feature is OFF unless LEGAL_CHAT_ENABLED is exactly "true" (checked by the caller via isLegalChatEnabled);
 *  - the account comes only from a verified auth context. Any user_id in the request body is ignored;
 *  - a case is read only when validateCaseAccess(uid, case owner, case id) passes. A missing case and a
 *    case owned by someone else both return 404, so existence is not leaked;
 *  - analyzer findings are returned as context tagged AI_INTERPRETATION. They are never fed into the
 *    engine as facts and never written into the analyzer tables;
 *  - chatbot persistence and usage go through ChatbotStore, which is separate from analyzer storage.
 *    A store failure returns 503 and does not affect analyzer code paths;
 *  - the engine is deterministic (no model call), so usage rows record zero tokens for now.
 */
import {
  analyze,
  OperatingMode,
  ProceduralStage,
  LEGAL_DISCLAIMER,
  type ChatRequest,
  type ChatResponse,
  type ReasoningInputs,
} from './engine';
import { sanitizeUntrustedText, validateCaseAccess } from './evidence';
import { searchSections, verifySections } from './retrieval';
import { resolveResponseAudience, ResponseAudience } from './response-audience';
import {
  buildAssistantUserMessage,
  guardNarrative,
  LEGAL_ASSISTANT_SYSTEM_PROMPT,
  MAX_MODEL_OUTPUT_TOKENS,
  type LegalModel,
  type NarrativeGuard,
} from './llm-port';

export const LEGAL_CHAT_FLAG = 'LEGAL_CHAT_ENABLED';
export const LEGAL_CHAT_FEATURE = 'legal_chat_engine_v1';
export const LEGAL_CHAT_MODEL_FEATURE = 'legal_chat_llm_v1';
const MODEL_TIMEOUT_MS = 20_000;
const DOCUMENT_EXCERPT_CHARS = 6_000;
export const MAX_QUERY_CHARS = 4000;
export const MAX_CLIENT_DOCUMENT_CHARS = 20000;
export const MAX_TITLE_CHARS = 60;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Only the exact string "true" enables the feature. Anything else, including unset, is off. */
export function isLegalChatEnabled(env: Record<string, string | undefined>): boolean {
  return env[LEGAL_CHAT_FLAG] === 'true';
}

/** Built by the route from a verified Firebase token. Never built from request fields. */
export interface AuthContext {
  readonly uid: string;
}

/**
 * How a stored finding may be used. Only ORIGINAL_EVIDENCE is a verbatim quote from a stored document.
 * The others are context. None of them is a judicial finding, and the assistant never presents one as fact.
 */
export type FindingLabel =
  | 'ORIGINAL_EVIDENCE'
  | 'ALLEGATION'
  | 'DISPUTED_STATEMENT'
  | 'JUDICIAL_FINDING'
  | 'AI_INTERPRETATION'
  | 'PARENT_NOTE';

export interface CaseFinding {
  readonly id: string;
  readonly summary: string;
  readonly label: FindingLabel;
  readonly analysisMode: 'basic' | 'deep' | null;
  readonly documentId: string | null;
  readonly pageNumber: number | null;
  /** Paragraph and character positions from the extraction pipeline, when it recorded them. Never inferred. */
  readonly paragraphNumber?: number | null;
  readonly startOffset?: number | null;
  readonly endOffset?: number | null;
  readonly quote: string | null;
  readonly eventDate: string | null;
  /** Where the finding was stored: the analyzer's point list, or the saved final case assessment. */
  readonly origin: 'analysis_item' | 'final_assessment' | 'lawyer_case_brief';
}

export interface CaseSnapshot {
  readonly id: string;
  readonly ownerId: string;
  readonly documentText: string | null;
  readonly analyzerFindings: ReadonlyArray<CaseFinding>;
  /** OWNER, or INVITED_REVIEWER when the caller reads through an accepted, unrevoked grant. Reviewer reads are professional only. */
  readonly accessedAs?: 'OWNER' | 'INVITED_REVIEWER';
}

/** Read-only access to case data. Implementations must not write. */
export interface ReadOnlyCaseProvider {
  /** Implementations should filter by auth.uid as well, so other accounts' rows are never returned. */
  getCase(caseId: string, auth: AuthContext): Promise<CaseSnapshot | null>;
}

export interface ChatSessionRecord {
  readonly id: string;
  readonly userId: string;
  readonly caseId: string | null;
}

/** Chatbot persistence. Separate tables from analyzer storage. */
export interface ChatbotStore {
  getSession(sessionId: string): Promise<ChatSessionRecord | null>;
  createSession(input: { userId: string; caseId: string | null; title: string }): Promise<ChatSessionRecord>;
  appendMessage(input: {
    sessionId: string;
    userId: string;
    role: 'user' | 'assistant';
    mode: string | null;
    content: string;
    promptInjectionDetected: boolean;
  }): Promise<void>;
  recordUsage(input: {
    userId: string;
    sessionId: string;
    feature: string;
    inputTokens: number;
    outputTokens: number;
  }): Promise<void>;
}

export interface LegalChatDeps {
  rows: ReasoningInputs['rows'];
  authorityCitations: ReasoningInputs['authorityCitations'];
  today: string;
  cases: ReadOnlyCaseProvider;
  store: ChatbotStore;
  /** Optional. Absent means the deterministic engine answer only. */
  model?: LegalModel;
  /** The starter release surfaces approved source summaries, not generalized case advice. */
  reviewedSourcesOnly?: boolean;
  /** Professional mode gate: true only for a verified reviewer of this matter, checked on every request. */
  isMatterReviewer?: (uid: string, matterId: string) => Promise<boolean>;
  /** Overall deadline for the model call, including waiting. Defaults to MODEL_TIMEOUT_MS. */
  modelTimeoutMs?: number;
}

/** Rejects after ms. The model call is abandoned, so a hung provider cannot hold the turn open. */
export function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('MODEL_TIMEOUT')), ms);
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

export type NarrativeResult =
  | { status: 'not_requested' }
  | { status: 'model_unavailable' }
  | { status: 'ok'; text: string; verified_citations: string[] }
  | { status: 'withheld_unverified_citations'; unverified_citations: string[] };

export interface LegalChatResult {
  status: number;
  body: Record<string, unknown>;
}

type Validated =
  | { ok: true; value: { query: string; mode: OperatingMode | undefined; stage: ProceduralStage | undefined; eventDate: string | null; caseId: string | null; sessionId: string | null; clientDocument: string | null; audience: string | undefined } }
  | { ok: false; message: string };

const MODES = new Set<string>(Object.values(OperatingMode));
const STAGES = new Set<string>(Object.values(ProceduralStage));
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

// General education never accepts a Binder attachment, copied prior assistant text, or metadata that could
// request a second implicit turn. The existing session_id identifies where this user-initiated turn is saved.
const GENERAL_EDUCATION_FIELDS = new Set(['query', 'session_id', 'event_date']);
const ONTARIO_CYFSA_URL = 'https://www.ontario.ca/laws/statute/17c14';

function isGeneralEducationRequest(raw: unknown): boolean {
  return !raw || typeof raw !== 'object' || Array.isArray(raw) ||
    Object.keys(raw).every(key => GENERAL_EDUCATION_FIELDS.has(key));
}

// Short preparation steps are application copy, not statements of law or directions about what to file.
function questionPreparation(sectionNumber: string): string {
  switch (sectionNumber) {
    case '88':
    case '89':
    case '90(1)':
      return 'Put the hearing notice and the date and time you were told about the removal in one note for duty counsel. If you are unsure about a date, mark it as uncertain rather than guessing.';
    case '93':
    case 'Rule 33(6)':
      return 'Mark the exact paragraph you want to ask about and note who originally supplied the information. That helps duty counsel separate what someone saw from what someone reported.';
    case '98':
      return 'Compare what you were asked to do with the wording in any signed order. If you only have an email or a request, note that difference for duty counsel.';
    default:
      return 'Write down the specific issue you want duty counsel to check and identify the notice or order it comes from, if there is one. That separates the general rule from what happened in your case.';
  }
}

function validateBody(raw: unknown): Validated {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, message: 'A JSON object body is required.' };
  const r = raw as Record<string, unknown>;

  if (typeof r.query !== 'string') return { ok: false, message: 'query must be a string.' };
  const query = r.query.trim();
  if (!query) return { ok: false, message: 'query must not be empty.' };
  if (Array.from(query).length > MAX_QUERY_CHARS) return { ok: false, message: `query must be ${MAX_QUERY_CHARS} characters or fewer.` };

  let mode: OperatingMode | undefined;
  if (r.mode !== undefined && r.mode !== null) {
    if (typeof r.mode !== 'string' || !MODES.has(r.mode)) return { ok: false, message: 'mode is not a supported operating mode.' };
    mode = r.mode as OperatingMode;
  }

  let stage: ProceduralStage | undefined;
  if (r.procedural_stage !== undefined && r.procedural_stage !== null) {
    if (typeof r.procedural_stage !== 'string' || !STAGES.has(r.procedural_stage)) return { ok: false, message: 'procedural_stage is not supported.' };
    stage = r.procedural_stage as ProceduralStage;
  }

  let eventDate: string | null = null;
  if (r.event_date !== undefined && r.event_date !== null) {
    if (typeof r.event_date !== 'string' || !ISO_DATE.test(r.event_date)) return { ok: false, message: 'event_date must be YYYY-MM-DD.' };
    eventDate = r.event_date;
  }

  let caseId: string | null = null;
  if (r.case_id !== undefined && r.case_id !== null) {
    if (typeof r.case_id !== 'string' || !UUID.test(r.case_id)) return { ok: false, message: 'case_id must be a UUID.' };
    caseId = r.case_id;
  }

  let sessionId: string | null = null;
  if (r.session_id !== undefined && r.session_id !== null) {
    if (typeof r.session_id !== 'string' || !UUID.test(r.session_id)) return { ok: false, message: 'session_id must be a UUID.' };
    sessionId = r.session_id;
  }

  let clientDocument: string | null = null;
  if (r.document_text !== undefined && r.document_text !== null) {
    if (typeof r.document_text !== 'string') return { ok: false, message: 'document_text must be a string.' };
    if (Array.from(r.document_text).length > MAX_CLIENT_DOCUMENT_CHARS) {
      return { ok: false, message: `document_text must be ${MAX_CLIENT_DOCUMENT_CHARS} characters or fewer.` };
    }
    clientDocument = r.document_text;
  }
  if (caseId && clientDocument) {
    return { ok: false, message: 'Send either case_id (its stored document is used) or document_text, not both.' };
  }

  let audience: string | undefined;
  if (r.audience !== undefined && r.audience !== null) {
    if (r.audience !== 'parent' && r.audience !== 'professional') return { ok: false, message: 'audience must be parent or professional.' };
    audience = r.audience;
  }

  return { ok: true, value: { query, mode, stage, eventDate, caseId, sessionId, clientDocument, audience } };
}

function titleFrom(query: string): string {
  return Array.from(query).slice(0, MAX_TITLE_CHARS).join('');
}

/** Removes the professional view from an engine response. Exported so the route contract can be tested directly. */
export function withoutProfessionalView(response: ChatResponse): Omit<ChatResponse, 'professional_legal_view'> {
  const { professional_legal_view: _withheld, ...parentView } = response;
  return parentView;
}

function reviewedSourceView(response: ChatResponse, query: string, deps: LegalChatDeps): ChatResponse {
  const clean = sanitizeUntrustedText(query).cleaned.toLowerCase();
  const normalize = (value: string) => ` ${value.replace(/[^a-z0-9]+/g, ' ').trim()} `;
  const words = normalize(clean);
  const dates = [...clean.matchAll(/\b20\d{2}-[01]\d-[0-3]\d\b/g)].map(([date]) => date);
  const historical = response.applicable_law_date < '2026-07-01' ||
    response.applicable_law_date > deps.today ||
    dates.some((date) => date < '2026-07-01' || date > deps.today) ||
    /\b(?:january|february|march|april|may|june)\s+(?:\d{1,2},?\s+)?2026\b/.test(clean) ||
    [...clean.matchAll(/\b(?:19|20)\d{2}\b/g)].some(([year]) => Number(year) < 2026 || Number(year) > Number(deps.today.slice(0, 4)));

  // A named rule is not a statute section. Preserve punctuation that distinguishes 33(6) from 33(6.1).
  const references = [...clean.matchAll(/\b(rule|subrule|sections?|subsections?|s\.?)\s*(\d+(?:\.\d+)?(?:\s*\([a-z0-9.]+\))*)/g)]
    .map(([, prefix, number]) => [prefix === 'rule' || prefix === 'subrule', number.replace(/\s+/g, '')] as const);
  const isRule = (row: LegalChatDeps['rows'][number]) => row.tier === 'regulation_and_court_rules' && /^rule /i.test(row.section_number);
  const matchesReference = (row: LegalChatDeps['rows'][number], [rule, ref]: typeof references[number]) => {
    const provision = row.section_number.toLowerCase().replace(/^rule\s+/, '').replace(/\s+/g, '');
    if (rule !== isRule(row)) return false;
    // Only this reviewed parent-launch summary explicitly covers the named subsection in its own text.
    // A generic base-number match would incorrectly treat e.g. s. 88(999) or Rule 33(6.1) as supported.
    const reviewedAlias = !rule && ref === '98(2)' && provision === '98' &&
      row.source_url === ONTARIO_CYFSA_URL && row.section_id === 'on_cyfsa_part_v_parent_launch-98-2026-07-01';
    return ref === provision || reviewedAlias;
  };
  // Parents often describe removal without naming CAS, the CYFSA, or the first hearing. Route this
  // narrow court/removal combination to the reviewed source, but don't assume who took the child.
  const saysTakenByOtherParent = /\b(?:my ex|other parent|father|mother|co parent)\b/.test(words);
  const asksAboutCourtAfterRemoval = !references.length && !saysTakenByOtherParent &&
    /\b(?:court|judge|hearing)\b/.test(words) &&
    /\b(?:took|taken|removed) (?:my|our|the) (?:child|kid|children|kids|son|daughter)(?: away)?\b|\b(?:child|kid|children|kids|son|daughter) (?:was|were|got) (?:taken|removed)\b/.test(words);
  const candidates = deps.rows.filter(row => references.length
    ? references.some(reference => matchesReference(row, reference))
    : asksAboutCourtAfterRemoval
      ? row.source_url === ONTARIO_CYFSA_URL && row.section_id === 'cyfsa_2017_part_v_starter-88-2026-07-01'
      : row.keywords.some(keyword => keyword.length >= 3 && words.includes(normalize(keyword))));
  const cutoffDate = [response.applicable_law_date, ...dates].sort()[0];
  // An unstructured mention of a calendar date is not reliable evidence of which consolidation applied.
  const ambiguousRuleDate = /\b(?:(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+\d{1,4}|\d{1,2}[/-]\d{1,2}[/-]\d{2,4})\b/.test(clean);
  const eligible = historical ? [] : candidates.filter((row) =>
    row.effective_date <= cutoffDate && !(isRule(row) && ambiguousRuleDate),
  );
  const retrieved = searchSections(eligible, asksAboutCourtAfterRemoval ? 'first hearing place of safety section 88' : clean, response.applicable_law_date, 3);
  const citations = verifySections(eligible, retrieved, response.applicable_law_date).map((citation) => {
    const row = eligible.find(({ section_id }) => section_id === citation.section_id)!;
    return {
      ...citation,
      effective_date: null,
      historical_note: `Reviewed summary of the consolidation starting ${row.effective_date}; that is not the provision's commencement date.`,
    };
  });
  const summaries = retrieved.map((row) => `${isRule(row) ? 'Family Law Rules r. ' + row.section_number.slice(5) : 'CYFSA s. ' + row.section_number}: ${row.text}`);
  const dateUnavailable = historical || (candidates.length > 0 && !eligible.length);
  const partialReferences = references.some(reference => !retrieved.some(row => matchesReference(row, reference)));
  const lead = dateUnavailable
    ? 'I can’t verify which Ontario rules applied on that date from this source library.'
    : citations.length
      ? (asksAboutCourtAfterRemoval
        ? 'If Children’s Aid took your child to a place of safety, this Ontario rule may apply. I can’t tell from your question who took the child or under what authority.'
        : 'Here is what the verified sources say. These are summaries, not a finding about your case.') +
        (partialReferences ? ' I couldn’t verify every reference in your question.' : '')
      : 'I don’t have a verified source to answer that question, so I won’t guess.';
  const nextStep = dateUnavailable
    ? 'Bring the date and the relevant notice or order to Ontario duty counsel so they can check which rule applied then.'
    : citations[0] ? questionPreparation(citations[0].section_number) : null;
  const missing = !dateUnavailable && !citations.length && !references.length
    ? ['What hearing, order, or court step are you trying to understand? Leave out names and document text.']
    : [];
  return {
    ...response,
    citations,
    parent_friendly_view: {
      what_this_means_for_you: lead,
      key_points: summaries,
      ...(nextStep ? { practical_next_steps: [nextStep] } : {}),
    },
    // Don't return legacy hard-coded guidance or user-supplied citations as verified facts.
    professional_legal_view: {},
    reasoning_framework_steps: [],
    missing_information: missing,
    evidence_classification: [],
    unverified_authorities: [],
  };
}

const NOT_FOUND: LegalChatResult = { status: 404, body: { error: 'NOT_FOUND' } };

/**
 * Handles one legal chat turn. The caller must have checked isLegalChatEnabled first; this function
 * also refuses when auth is missing so that it is safe to call directly.
 */
export async function handleLegalChat(
  auth: AuthContext | null,
  rawBody: unknown,
  deps: LegalChatDeps,
): Promise<LegalChatResult> {
  if (!auth || !auth.uid) return { status: 401, body: { error: 'AUTH_REQUIRED' } };

  if (deps.reviewedSourcesOnly && !isGeneralEducationRequest(rawBody)) {
    return { status: 400, body: { error: 'GENERAL_QUESTIONS_ONLY' } };
  }
  const parsed = validateBody(rawBody);
  if (parsed.ok === false) return { status: 400, body: { error: 'INVALID_REQUEST', message: parsed.message } };
  const v = parsed.value;

  // Professional mode is decided on every request: a verified reviewer of the named case, never a default.
  let audience: ResponseAudience = ResponseAudience.PARENT;
  if (v.audience === ResponseAudience.PROFESSIONAL) {
    if (!v.caseId) return { status: 403, body: { error: 'PROFESSIONAL_MODE_REQUIRES_CASE' } };
    let reviewer = false;
    try {
      reviewer = deps.isMatterReviewer ? (await deps.isMatterReviewer(auth.uid, v.caseId)) === true : false;
    } catch {
      return { status: 503, body: { error: 'REVIEWER_CHECK_UNAVAILABLE' } };
    }
    const decision = resolveResponseAudience(v.audience, reviewer);
    if (decision.ok === false) return { status: 403, body: { error: decision.reason } };
    audience = decision.audience;
  }

  // Load the case first, so an unauthorized case cannot reveal anything through later steps.
  let documentText: string | null = v.clientDocument;
  let analyzerFindings: CaseSnapshot['analyzerFindings'] = [];
  let caseId: string | null = null;
  if (v.caseId) {
    let snapshot: CaseSnapshot | null;
    try {
      snapshot = await deps.cases.getCase(v.caseId, auth);
    } catch {
      return { status: 503, body: { error: 'CASE_SOURCE_UNAVAILABLE' } };
    }
    const reviewerRead = snapshot?.accessedAs === 'INVITED_REVIEWER' && audience === ResponseAudience.PROFESSIONAL;
    if (!snapshot || !(validateCaseAccess(auth.uid, snapshot.ownerId, snapshot.id) || reviewerRead)) return NOT_FOUND;
    caseId = snapshot.id;
    documentText = snapshot.documentText;
    analyzerFindings = snapshot.analyzerFindings;
  }

  // Session ownership is checked before anything is written.
  let session: ChatSessionRecord | null = null;
  try {
    if (v.sessionId) {
      session = await deps.store.getSession(v.sessionId);
      if (!session || session.userId !== auth.uid) return NOT_FOUND;
      if (session.caseId !== caseId) return { status: 400, body: { error: 'INVALID_REQUEST', message: 'session_id does not belong to this case.' } };
    }
  } catch {
    return { status: 503, body: { error: 'CHATBOT_STORE_UNAVAILABLE' } };
  }

  const request: ChatRequest = {
    query: v.query,
    mode: v.mode,
    procedural_stage: v.stage,
    event_date: v.eventDate,
    case_id: caseId,
    user_id: auth.uid,
    document_text: documentText,
  };

  let response: ChatResponse;
  try {
    response = analyze(request, { rows: deps.rows, authorityCitations: deps.authorityCitations, today: deps.today });
  } catch {
    return { status: 500, body: { error: 'ENGINE_ERROR' } };
  }

  if (deps.reviewedSourcesOnly) response = reviewedSourceView(response, v.query, deps);
  const parentAnalysis = withoutProfessionalView(response);

  // Optional model narrative. Its failure is reported in the response and never fails the turn.
  let narrative: NarrativeResult = { status: 'not_requested' };
  const modelTimeoutMs = deps.modelTimeoutMs ?? MODEL_TIMEOUT_MS;
  let modelUsage: { inputTokens: number; outputTokens: number } | null = null;
  if (deps.model && !deps.reviewedSourcesOnly && (!request.event_date || response.citations.length > 0)) {
    const sections = response.citations.map((c) => ({ section_number: c.section_number, title: c.title, citation: c.relevance_explanation }));
    const findingsForModel = analyzerFindings.map((f) => ({ label: f.label, summary: f.summary }));
    const user = buildAssistantUserMessage({
      query: v.query,
      activeMode: response.active_mode,
      sections,
      findings: findingsForModel,
      documentExcerpt: documentText ? documentText.slice(0, DOCUMENT_EXCERPT_CHARS) : null,
    });
    try {
      const out = await withTimeout(
        deps.model({ system: LEGAL_ASSISTANT_SYSTEM_PROMPT, user, maxTokens: MAX_MODEL_OUTPUT_TOKENS, timeoutMs: modelTimeoutMs }),
        modelTimeoutMs,
      );
      modelUsage = { inputTokens: out.inputTokens, outputTokens: out.outputTokens };
      const guard: NarrativeGuard = guardNarrative(out.text, eligibleSections(deps.rows, request.event_date ?? null), deps.authorityCitations);
      narrative =
        guard.status === 'ok'
          ? { status: 'ok', text: guard.text, verified_citations: guard.verifiedCitations }
          : { status: 'withheld_unverified_citations', unverified_citations: guard.unverifiedCitations };
    } catch {
      narrative = { status: 'model_unavailable' };
    }
  }

  // Persist after the engine succeeds. A store failure is reported, not hidden, and is isolated from analyzer code.
  try {
    if (!session) {
      session = await deps.store.createSession({ userId: auth.uid, caseId, title: titleFrom(v.query) });
    }
    await deps.store.appendMessage({
      sessionId: session.id,
      userId: auth.uid,
      role: 'user',
      mode: v.mode ?? null,
      content: v.query,
      promptInjectionDetected: response.prompt_injection_detected,
    });
    await deps.store.appendMessage({
      sessionId: session.id,
      userId: auth.uid,
      role: 'assistant',
      mode: response.active_mode,
      content: JSON.stringify({ analysis: parentAnalysis, narrative, disclaimer: LEGAL_DISCLAIMER }),
      promptInjectionDetected: false,
    });
    await deps.store.recordUsage({
      userId: auth.uid,
      sessionId: session.id,
      feature: modelUsage ? LEGAL_CHAT_MODEL_FEATURE : LEGAL_CHAT_FEATURE,
      inputTokens: modelUsage?.inputTokens ?? 0,
      outputTokens: modelUsage?.outputTokens ?? 0,
    });
  } catch {
    return { status: 503, body: { error: 'CHATBOT_STORE_UNAVAILABLE' } };
  }

  return {
    status: 200,
    body: {
      session_id: session.id,
      // Default-deny: the professional view is withheld from every response until the reviewer gate for professional
      // mode is decided (response-audience.ts). Parents never receive it through this route.
      analysis: audience === ResponseAudience.PROFESSIONAL && !deps.reviewedSourcesOnly ? response : parentAnalysis,
      narrative,
      disclaimer: LEGAL_DISCLAIMER,
      case_context: caseId
        ? {
            case_id: caseId,
            analyzer_findings: analyzerFindings.map((f) => ({
              id: f.id,
              summary: f.summary,
              label: f.label,
              analysis_mode: f.analysisMode,
              document_id: f.documentId,
              page_number: f.pageNumber,
              paragraph_number: f.paragraphNumber ?? null,
              start_offset: f.startOffset ?? null,
              end_offset: f.endOffset ?? null,
              quote: f.quote,
              event_date: f.eventDate,
              origin: f.origin,
            })),
          }
        : null,
    },
  };
}
