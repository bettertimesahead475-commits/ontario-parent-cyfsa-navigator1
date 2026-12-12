/**
 * Cloudflare Pages Functions — Case-Action Workspace routes.
 *
 * Ports api/caseActionWorkspaceRoutes.ts natively to Cloudflare Pages Functions
 * via PostgREST (redirect: 'manual', fail-closed auth & matter membership checks).
 *
 * Routed from functions/api/matters/[[path]].ts for:
 *   /api/matters/:matterId/case-actions/...
 */
import { verifyFirebaseRequest } from './_auth-check';
import {
  CaseError,
  createRest,
  resolveActiveAccount,
  type CaseEnv,
  type Rest,
} from './_parent-cases';
import { containsQuoteOnWordBoundaries } from '../../shared/quoteVerification';

export interface CaseActionsDeps {
  fetcher?: typeof fetch;
  authenticate?: typeof verifyFirebaseRequest;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NO_STORE = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: NO_STORE });
const MAX_BODY_BYTES = 128 * 1024;

const AUTHORITY_TYPES = new Set([
  'COURT_ORDERED',
  'STATUTORY_REGULATORY',
  'CAS_REQUESTED',
  'SERVICE_PROVIDER_REQUESTED',
  'AGREED_CONSENTED',
  'LAWYER_REQUESTED',
  'NAVIGATOR_SUGGESTED',
  'PARENT_CREATED',
]);
const REVIEW_STATES = new Set(['PROPOSED', 'CONFIRMED', 'REJECTED', 'ARCHIVED']);
const COMPLETION_STATES = new Set(['NOT_STARTED', 'IN_PROGRESS', 'COMPLETED', 'NOT_APPLICABLE', 'SUPERSEDED']);
const DISPUTE_STATES = new Set(['NOT_DISPUTED', 'DISPUTED', 'RESOLVED']);
const DISPUTE_TYPES = new Set([
  'NO_LEGAL_AUTHORITY',
  'FACTUALLY_INACCURATE',
  'UNREASONABLE_CONDITION',
  'IMPOSSIBLE_DEADLINE',
  'OTHER',
]);
const PROVENANCE_TYPES = new Set([
  'DOCUMENT_ANALYZER_EXTRACTED',
  'COURT_ORDER_PARSED',
  'CAS_CORRESPONDENCE',
  'PROFESSIONAL_RECOMMENDED',
  'PARENT_MANUAL_ENTRY',
]);
const EVIDENCE_TYPES = new Set([
  'COMPLETION_CERTIFICATE',
  'ATTENDANCE_RECORD',
  'SCREENING_RESULT',
  'RECEIPT_PROOF',
  'CORRESPONDENCE_EMAIL_TEXT',
  'COURT_FILING_STAMP',
  'PARENT_JOURNAL_LOG',
  'PHOTO_EVIDENCE',
]);

export function isCaseActionsPath(pathname: string): boolean {
  return /^\/api\/matters\/[^/]+\/case-actions(?:\/|$)/.test(pathname);
}

function requireUuid(value: unknown, label: string): string {
  if (typeof value !== 'string' || !UUID.test(value)) {
    throw new CaseError(400, 'INVALID_INPUT', `${label} must be a valid UUID.`);
  }
  return value;
}

function requireEnum(value: unknown, allowed: Set<string>, label: string): string {
  if (typeof value !== 'string' || !allowed.has(value)) {
    throw new CaseError(400, 'INVALID_INPUT', `Invalid ${label}.`);
  }
  return value;
}

function optionalEnum(value: string | null, allowed: Set<string>, label: string): string | null {
  if (!value) return null;
  return requireEnum(value, allowed, label);
}

function calculateIsOverdue(dueAt: string | null | undefined, completionState: string): boolean {
  if (!dueAt) return false;
  if (completionState === 'COMPLETED' || completionState === 'SUPERSEDED' || completionState === 'NOT_APPLICABLE') {
    return false;
  }
  const deadline = new Date(dueAt).getTime();
  return Number.isFinite(deadline) && deadline < Date.now();
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function parseExplicitDueDate(dueDateStr?: unknown): string | null {
  if (typeof dueDateStr !== 'string') return null;
  const trimmed = dueDateStr.trim();
  if (!trimmed) return null;
  if (/as soon as possible|asp|immediately|shortly|promptly|without delay|upon request|tbd/i.test(trimmed)) {
    return null;
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2}))?$/.exec(trimmed);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const calendar = new Date(Date.UTC(year, month - 1, day));
  if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day) {
    return null;
  }
  if (match[4] !== undefined && (Number(match[4]) > 23 || Number(match[5]) > 59 || Number(match[6]) > 59)) {
    return null;
  }
  const parsed = Date.parse(match[4] === undefined ? `${trimmed}T00:00:00.000Z` : trimmed);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function sanitizeAuthorityType(proposed: unknown, sourceSample: string): string {
  if (typeof proposed !== 'string' || !AUTHORITY_TYPES.has(proposed)) {
    return 'NAVIGATOR_SUGGESTED';
  }
  if (
    sourceSample &&
    /cas worker|children's aid|cas request|cas letter|cas email|cas plan/i.test(sourceSample) &&
    (proposed === 'COURT_ORDERED' || proposed === 'STATUTORY_REGULATORY')
  ) {
    return 'CAS_REQUESTED';
  }
  return proposed;
}

function stripReviewerFields(row: Record<string, any>, isReviewer: boolean): Record<string, any> {
  if (isReviewer) return row;
  const { lawyer_notes: _omitted, ...rest } = row;
  return rest;
}

async function readJsonBody(request: Request): Promise<Record<string, any>> {
  const text = await request.text();
  if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) {
    throw new CaseError(413, 'BODY_TOO_LARGE', 'Request body exceeds maximum size.');
  }
  if (!text.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new CaseError(400, 'INVALID_INPUT', 'A valid JSON request body is required.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CaseError(400, 'INVALID_INPUT', 'A JSON object body is required.');
  }
  return parsed as Record<string, any>;
}

async function requireMatterMember(rest: Rest, accountId: string, matterId: string) {
  const rows = await rest(
    'GET',
    `navigator_matter_members?select=role&matter_id=eq.${matterId}&account_id=eq.${accountId}&limit=2`,
  );
  if (!Array.isArray(rows) || rows.length !== 1) {
    throw new CaseError(403, 'UNAUTHORIZED', 'You do not have access to this matter.');
  }
  const role = String(rows[0].role ?? '');
  if (role !== 'OWNER' && role !== 'REVIEWER') {
    throw new CaseError(403, 'UNAUTHORIZED', 'You do not have access to this matter.');
  }
  return { role, isOwner: role === 'OWNER', isReviewer: role === 'REVIEWER' };
}

async function logAuditEvent(
  rest: Rest,
  matterId: string,
  accountId: string,
  eventType: string,
  payload: Record<string, unknown>,
): Promise<void> {
  try {
    await rest(
      'POST',
      'navigator_events',
      {
        matter_id: matterId,
        actor_account_id: accountId,
        event_type: eventType,
        payload,
        created_at: new Date().toISOString(),
      },
      'return=minimal',
    );
  } catch {
    // Non-blocking audit trail best effort (matches Express service behavior).
  }
}

async function assertBelongsToMatter(
  rest: Rest,
  table: string,
  id: string,
  matterId: string,
  label: string,
  extra?: { column: string; expected: string },
): Promise<Record<string, any>> {
  const cols = extra ? `id,matter_id,${extra.column}` : 'id,matter_id';
  const rows = await rest('GET', `${table}?select=${cols}&id=eq.${id}&limit=1`);
  const row = Array.isArray(rows) ? rows[0] : null;
  if (!row || row.matter_id !== matterId || (extra && row[extra.column] !== extra.expected)) {
    throw new CaseError(400, 'INVALID_REFERENCE', `${label} does not belong to this matter.`);
  }
  return row;
}

async function handleListRequirements(
  rest: Rest,
  matterId: string,
  isReviewer: boolean,
  searchParams: URLSearchParams,
) {
  const filters: string[] = [`matter_id=eq.${matterId}`, 'order=created_at.desc', 'limit=500'];
  const reviewState = optionalEnum(searchParams.get('reviewState'), REVIEW_STATES, 'reviewState');
  const completionState = optionalEnum(searchParams.get('completionState'), COMPLETION_STATES, 'completionState');
  const disputeState = optionalEnum(searchParams.get('disputeState'), DISPUTE_STATES, 'disputeState');
  const authorityType = optionalEnum(searchParams.get('authorityType'), AUTHORITY_TYPES, 'authorityType');
  if (reviewState) filters.push(`review_state=eq.${reviewState}`);
  if (completionState) filters.push(`completion_state=eq.${completionState}`);
  if (disputeState) filters.push(`dispute_state=eq.${disputeState}`);
  if (authorityType) filters.push(`authority_type=eq.${authorityType}`);

  const rows = await rest('GET', `navigator_case_requirements?select=*&${filters.join('&')}`);
  if (!Array.isArray(rows)) throw new CaseError(503, 'CASE_DATABASE_UNAVAILABLE');
  return rows.map((row: Record<string, any>) => ({
    ...stripReviewerFields(row, isReviewer),
    isOverdue: calculateIsOverdue(row.due_at, row.completion_state),
  }));
}

async function handleGetRequirement(rest: Rest, matterId: string, requirementId: string, isReviewer: boolean) {
  const [reqRows, actionRows, evidenceRows] = await Promise.all([
    rest('GET', `navigator_case_requirements?select=*&id=eq.${requirementId}&matter_id=eq.${matterId}&limit=1`),
    rest('GET', `navigator_case_actions?select=*&requirement_id=eq.${requirementId}&matter_id=eq.${matterId}&order=sort_order.asc&limit=500`),
    rest('GET', `navigator_action_evidence_links?select=*&requirement_id=eq.${requirementId}&matter_id=eq.${matterId}&limit=500`),
  ]);
  const row = Array.isArray(reqRows) ? reqRows[0] : null;
  if (!row) throw new CaseError(404, 'NOT_FOUND', 'Requirement not found.');
  return {
    ...stripReviewerFields(row, isReviewer),
    isOverdue: calculateIsOverdue(row.due_at, row.completion_state),
    actions: Array.isArray(actionRows) ? actionRows : [],
    evidenceLinks: Array.isArray(evidenceRows) ? evidenceRows : [],
  };
}

async function handleCreateRequirement(
  rest: Rest,
  matterId: string,
  accountId: string,
  isReviewer: boolean,
  body: Record<string, any>,
) {
  if (typeof body.title !== 'string' || !body.title.trim()) {
    throw new CaseError(400, 'INVALID_INPUT', 'Requirement title is required.');
  }
  const authorityType = requireEnum(body.authorityType, AUTHORITY_TYPES, 'authorityType');
  const reviewState = body.reviewState === undefined ? 'CONFIRMED' : requireEnum(body.reviewState, REVIEW_STATES, 'reviewState');
  const completionState = body.completionState === undefined ? 'NOT_STARTED' : requireEnum(body.completionState, COMPLETION_STATES, 'completionState');
  const provenanceType = body.provenanceType == null ? 'PARENT_MANUAL_ENTRY' : requireEnum(body.provenanceType, PROVENANCE_TYPES, 'provenanceType');

  let sourceDocumentId: string | null = null;
  if (body.sourceDocumentId) {
    sourceDocumentId = requireUuid(body.sourceDocumentId, 'sourceDocumentId');
    await assertBelongsToMatter(rest, 'navigator_documents', sourceDocumentId, matterId, 'Source document');
  }
  let sourceDocumentVersionId: string | null = null;
  if (body.sourceDocumentVersionId) {
    sourceDocumentVersionId = requireUuid(body.sourceDocumentVersionId, 'sourceDocumentVersionId');
    await assertBelongsToMatter(
      rest,
      'navigator_document_versions',
      sourceDocumentVersionId,
      matterId,
      'Source document version',
      sourceDocumentId ? { column: 'document_id', expected: sourceDocumentId } : undefined,
    );
  }

  const newRow = {
    matter_id: matterId,
    title: body.title.trim().slice(0, 500),
    description: typeof body.description === 'string' ? body.description.slice(0, 4000) : null,
    authority_type: authorityType,
    review_state: reviewState,
    completion_state: completionState,
    dispute_state: 'NOT_DISPUTED',
    due_at: typeof body.dueAt === 'string' && body.dueAt.trim() ? body.dueAt.trim() : null,
    provenance_type: provenanceType,
    source_document_id: sourceDocumentId,
    source_document_version_id: sourceDocumentVersionId,
    source_page_number: typeof body.sourcePageNumber === 'number' ? body.sourcePageNumber : null,
    source_exact_quote: typeof body.sourceExactQuote === 'string' ? body.sourceExactQuote.slice(0, 2000) : null,
    source_author_or_speaker: typeof body.sourceAuthorOrSpeaker === 'string' ? body.sourceAuthorOrSpeaker.slice(0, 500) : null,
    source_event_date: typeof body.sourceEventDate === 'string' ? body.sourceEventDate : null,
    linked_legal_provision_id: typeof body.linkedLegalProvisionId === 'string' ? body.linkedLegalProvisionId : null,
    lawyer_notes: isReviewer && typeof body.lawyerNotes === 'string' ? body.lawyerNotes : null,
    verified_by_lawyer_at: isReviewer && body.lawyerNotes ? new Date().toISOString() : null,
    created_by_account_id: accountId,
    updated_by_account_id: accountId,
  };

  const created = await rest('POST', 'navigator_case_requirements?select=*', newRow, 'return=representation');
  const row = Array.isArray(created) ? created[0] : created;
  if (!row?.id) throw new CaseError(503, 'CASE_DATABASE_UNAVAILABLE');
  await logAuditEvent(rest, matterId, accountId, 'CASE_REQUIREMENT_CREATED', {
    requirementId: row.id,
    authorityType: row.authority_type,
    reviewState: row.review_state,
  });
  return stripReviewerFields(row, isReviewer);
}

async function handleUpdateRequirement(
  rest: Rest,
  matterId: string,
  requirementId: string,
  accountId: string,
  access: { isOwner: boolean; isReviewer: boolean },
  updates: Record<string, any>,
) {
  const existingRows = await rest(
    'GET',
    `navigator_case_requirements?select=*&id=eq.${requirementId}&matter_id=eq.${matterId}&limit=1`,
  );
  const existing = Array.isArray(existingRows) ? existingRows[0] : null;
  if (!existing) throw new CaseError(404, 'NOT_FOUND', 'Requirement not found.');

  const patch: Record<string, unknown> = {
    updated_by_account_id: accountId,
    updated_at: new Date().toISOString(),
  };
  if (updates.title !== undefined) {
    if (typeof updates.title !== 'string' || !updates.title.trim()) {
      throw new CaseError(400, 'INVALID_INPUT', 'Requirement title cannot be empty.');
    }
    patch.title = updates.title.trim().slice(0, 500);
  }
  if (updates.description !== undefined) {
    patch.description = typeof updates.description === 'string' ? updates.description.slice(0, 4000) : null;
  }
  if (updates.authorityType !== undefined) {
    const nextAuth = requireEnum(updates.authorityType, AUTHORITY_TYPES, 'authorityType');
    if (nextAuth !== existing.authority_type) patch.authority_type = nextAuth;
  }
  if (updates.reviewState !== undefined) {
    patch.review_state = requireEnum(updates.reviewState, REVIEW_STATES, 'reviewState');
  }
  if (updates.completionState !== undefined) {
    const nextComp = requireEnum(updates.completionState, COMPLETION_STATES, 'completionState');
    patch.completion_state = nextComp;
    if (nextComp === 'COMPLETED' && !existing.completed_at) {
      patch.completed_at = new Date().toISOString();
    }
  }
  if (updates.dueAt !== undefined) {
    patch.due_at = typeof updates.dueAt === 'string' && updates.dueAt.trim() ? updates.dueAt.trim() : null;
  }
  if (updates.lawyerNotes !== undefined) {
    if (!access.isReviewer && !access.isOwner) {
      throw new CaseError(403, 'UNAUTHORIZED', 'Only authorized reviewers or matter owners can add professional notes.');
    }
    patch.lawyer_notes = updates.lawyerNotes;
    if (access.isReviewer) patch.verified_by_lawyer_at = new Date().toISOString();
  }

  const updated = await rest(
    'PATCH',
    `navigator_case_requirements?id=eq.${requirementId}&matter_id=eq.${matterId}&select=*`,
    patch,
    'return=representation',
  );
  const row = Array.isArray(updated) ? updated[0] : null;
  if (!row?.id) throw new CaseError(404, 'NOT_FOUND', 'Requirement not found.');

  if (patch.authority_type && patch.authority_type !== existing.authority_type) {
    await logAuditEvent(rest, matterId, accountId, 'CASE_REQUIREMENT_AUTHORITY_CHANGED', {
      requirementId,
      priorAuthorityType: existing.authority_type,
      newAuthorityType: patch.authority_type,
    });
  }
  return stripReviewerFields(row, access.isReviewer);
}

async function handleAnalyzerExtract(
  rest: Rest,
  matterId: string,
  accountId: string,
  isReviewer: boolean,
  body: Record<string, any>,
) {
  const documentId = requireUuid(body.documentId, 'documentId');
  const documentVersionId = body.documentVersionId ? requireUuid(body.documentVersionId, 'documentVersionId') : null;
  await assertBelongsToMatter(rest, 'navigator_documents', documentId, matterId, 'Document');
  if (documentVersionId) {
    await assertBelongsToMatter(rest, 'navigator_document_versions', documentVersionId, matterId, 'Document version', {
      column: 'document_id',
      expected: documentId,
    });
  }

  const candidates = Array.isArray(body.candidates) ? body.candidates : [];
  if (candidates.length === 0) {
    return { extractedCount: 0, items: [], skippedDuplicates: 0, notice: 'No actionable candidates found in document payload.' };
  }

  const existing = await rest(
    'GET',
    `navigator_case_requirements?select=id,title,authority_type,source_document_id,source_page_number,source_exact_quote&matter_id=eq.${matterId}&limit=1000`,
  );
  const existingList: Record<string, any>[] = Array.isArray(existing) ? [...existing] : [];
  const docText = typeof body.documentText === 'string' ? normalizeWhitespace(body.documentText) : '';
  const insertedItems: Record<string, any>[] = [];
  let skippedDuplicates = 0;

  for (const candidate of candidates) {
    if (!candidate || typeof candidate.title !== 'string' || !candidate.title.trim()) continue;
    const exactQuote = typeof candidate.sourceExactQuote === 'string' ? candidate.sourceExactQuote.trim() : null;
    if (!exactQuote || !docText || !containsQuoteOnWordBoundaries(docText, normalizeWhitespace(exactQuote))) {
      continue;
    }
    if (typeof candidate.confidence === 'number' && candidate.confidence < 0.5) continue;

    const titleTrimmed = candidate.title.trim().slice(0, 500);
    const authorityType = sanitizeAuthorityType(
      candidate.proposedAuthorityType,
      exactQuote || (typeof candidate.description === 'string' ? candidate.description : ''),
    );
    const dueAt = parseExplicitDueDate(candidate.explicitDueDate);
    const normQuote = normalizeWhitespace(exactQuote);
    const normTitle = normalizeWhitespace(titleTrimmed).toLowerCase();

    const isDuplicate = existingList.some(
      ex =>
        (ex.source_document_id === documentId &&
          ex.source_exact_quote &&
          normalizeWhitespace(String(ex.source_exact_quote)) === normQuote) ||
        (normalizeWhitespace(String(ex.title || '')).toLowerCase() === normTitle && ex.authority_type === authorityType),
    );
    if (isDuplicate) {
      skippedDuplicates++;
      continue;
    }

    const pageNum = typeof candidate.sourcePageNumber === 'number' && candidate.sourcePageNumber > 0 ? candidate.sourcePageNumber : null;
    const newRow = {
      matter_id: matterId,
      title: titleTrimmed,
      description: typeof candidate.description === 'string' ? candidate.description.trim().slice(0, 2000) : null,
      authority_type: authorityType,
      review_state: 'PROPOSED',
      completion_state: 'NOT_STARTED',
      dispute_state: 'NOT_DISPUTED',
      due_at: dueAt,
      provenance_type: 'DOCUMENT_ANALYZER_EXTRACTED',
      source_document_id: documentId,
      source_document_version_id: documentVersionId,
      source_page_number: pageNum,
      source_exact_quote: exactQuote.slice(0, 2000),
      source_author_or_speaker: typeof candidate.sourceAuthorOrSpeaker === 'string' ? candidate.sourceAuthorOrSpeaker.trim().slice(0, 500) : null,
      source_event_date: typeof candidate.sourceEventDate === 'string' ? candidate.sourceEventDate.trim() : null,
      lawyer_notes: null,
      created_by_account_id: accountId,
      updated_by_account_id: accountId,
    };

    const created = await rest('POST', 'navigator_case_requirements?select=*', newRow, 'return=representation');
    const row = Array.isArray(created) ? created[0] : created;
    if (!row?.id) continue;
    existingList.push(row);
    insertedItems.push({
      ...stripReviewerFields(row, isReviewer),
      isOverdue: calculateIsOverdue(row.due_at, row.completion_state),
    });
  }

  if (insertedItems.length > 0) {
    await logAuditEvent(rest, matterId, accountId, 'CASE_REQUIREMENTS_ANALYZER_EXTRACTED', {
      documentId,
      documentVersionId,
      extractedCount: insertedItems.length,
      skippedDuplicates,
    });
  }

  return { extractedCount: insertedItems.length, items: insertedItems, skippedDuplicates };
}

export async function handleCaseActionWorkspace(request: Request, env: CaseEnv, deps: CaseActionsDeps = {}): Promise<Response> {
  try {
    const identity = await (deps.authenticate || verifyFirebaseRequest)(request, env);
    if (identity.status !== 'verified') {
      return json(
        { code: 'SIGN_IN_REQUIRED', error: 'Authentication required.' },
        identity.status === 'denied' ? 401 : 503,
      );
    }

    const url = new URL(request.url);
    const match = /^\/api\/matters\/([^/]+)\/case-actions\/?(.*)$/.exec(url.pathname);
    if (!match) return json({ code: 'NOT_FOUND', error: 'Route not found.' }, 404);

    const matterId = requireUuid(decodeURIComponent(match[1]), 'matterId');
    const subParts = match[2].split('/').filter(Boolean).map(p => decodeURIComponent(p));
    const method = request.method.toUpperCase();

    const rest = createRest(env, deps.fetcher || fetch);
    const account = await resolveActiveAccount(rest, identity.uid, identity.email);
    const access = await requireMatterMember(rest, account.id, matterId);

    // POST /analyzer-extract
    if (subParts.length === 1 && subParts[0] === 'analyzer-extract') {
      if (method !== 'POST') return json({ code: 'METHOD_NOT_ALLOWED', error: 'Only POST is supported.' }, 405);
      const body = await readJsonBody(request);
      return json(await handleAnalyzerExtract(rest, matterId, account.id, access.isReviewer, body));
    }

    // /requirements...
    if (subParts[0] === 'requirements') {
      if (subParts.length === 1) {
        if (method === 'GET') {
          return json(await handleListRequirements(rest, matterId, access.isReviewer, url.searchParams));
        }
        if (method === 'POST') {
          const body = await readJsonBody(request);
          return json(await handleCreateRequirement(rest, matterId, account.id, access.isReviewer, body));
        }
        return json({ code: 'METHOD_NOT_ALLOWED', error: 'Method not allowed.' }, 405);
      }

      const requirementId = requireUuid(subParts[1], 'requirementId');
      if (subParts.length === 2) {
        if (method === 'GET') return json(await handleGetRequirement(rest, matterId, requirementId, access.isReviewer));
        if (method === 'PATCH') {
          const body = await readJsonBody(request);
          return json(await handleUpdateRequirement(rest, matterId, requirementId, account.id, access, body));
        }
        return json({ code: 'METHOD_NOT_ALLOWED', error: 'Method not allowed.' }, 405);
      }

      if (subParts.length === 3) {
        const sub = subParts[2];
        if (sub === 'confirm' && method === 'POST') {
          return json(await handleUpdateRequirement(rest, matterId, requirementId, account.id, access, { reviewState: 'CONFIRMED' }));
        }
        if (sub === 'reject' && method === 'POST') {
          return json(await handleUpdateRequirement(rest, matterId, requirementId, account.id, access, { reviewState: 'REJECTED' }));
        }
        if (sub === 'archive' && method === 'POST') {
          return json(await handleUpdateRequirement(rest, matterId, requirementId, account.id, access, { reviewState: 'ARCHIVED' }));
        }
        if (sub === 'dispute' && method === 'POST') {
          const body = await readJsonBody(request);
          const disputeType = requireEnum(body.disputeType, DISPUTE_TYPES, 'disputeType');
          const updated = await rest(
            'PATCH',
            `navigator_case_requirements?id=eq.${requirementId}&matter_id=eq.${matterId}&select=*`,
            {
              dispute_state: 'DISPUTED',
              dispute_type: disputeType,
              dispute_note: typeof body.disputeNote === 'string' ? body.disputeNote.slice(0, 2000) : null,
              updated_by_account_id: account.id,
              updated_at: new Date().toISOString(),
            },
            'return=representation',
          );
          const row = Array.isArray(updated) ? updated[0] : null;
          if (!row?.id) throw new CaseError(404, 'NOT_FOUND', 'Requirement not found.');
          await logAuditEvent(rest, matterId, account.id, 'CASE_REQUIREMENT_DISPUTED', { requirementId, disputeType });
          return json(stripReviewerFields(row, access.isReviewer));
        }
        if (sub === 'resolve-dispute' && method === 'POST') {
          const body = await readJsonBody(request);
          const updated = await rest(
            'PATCH',
            `navigator_case_requirements?id=eq.${requirementId}&matter_id=eq.${matterId}&select=*`,
            {
              dispute_state: 'RESOLVED',
              dispute_note: typeof body.resolutionNote === 'string' ? body.resolutionNote.slice(0, 2000) : null,
              updated_by_account_id: account.id,
              updated_at: new Date().toISOString(),
            },
            'return=representation',
          );
          const row = Array.isArray(updated) ? updated[0] : null;
          if (!row?.id) throw new CaseError(404, 'NOT_FOUND', 'Requirement not found.');
          await logAuditEvent(rest, matterId, account.id, 'CASE_REQUIREMENT_DISPUTE_RESOLVED', { requirementId });
          return json(stripReviewerFields(row, access.isReviewer));
        }
        if (sub === 'actions') {
          if (method === 'GET') {
            const rows = await rest(
              'GET',
              `navigator_case_actions?select=*&requirement_id=eq.${requirementId}&matter_id=eq.${matterId}&order=sort_order.asc&limit=500`,
            );
            return json(Array.isArray(rows) ? rows : []);
          }
          if (method === 'POST') {
            const body = await readJsonBody(request);
            if (typeof body.title !== 'string' || !body.title.trim()) {
              throw new CaseError(400, 'INVALID_INPUT', 'Action title is required.');
            }
            await assertBelongsToMatter(rest, 'navigator_case_requirements', requirementId, matterId, 'Requirement');
            const created = await rest(
              'POST',
              'navigator_case_actions?select=*',
              {
                matter_id: matterId,
                requirement_id: requirementId,
                title: body.title.trim().slice(0, 500),
                description: typeof body.description === 'string' ? body.description.slice(0, 4000) : null,
                status: 'PENDING',
                due_at: typeof body.dueAt === 'string' && body.dueAt.trim() ? body.dueAt.trim() : null,
                sort_order: typeof body.sortOrder === 'number' ? body.sortOrder : 0,
                created_by_account_id: account.id,
                updated_by_account_id: account.id,
              },
              'return=representation',
            );
            const row = Array.isArray(created) ? created[0] : created;
            if (!row?.id) throw new CaseError(503, 'CASE_DATABASE_UNAVAILABLE');
            await logAuditEvent(rest, matterId, account.id, 'CASE_ACTION_CREATED', { actionId: row.id, requirementId });
            return json(row);
          }
          return json({ code: 'METHOD_NOT_ALLOWED', error: 'Method not allowed.' }, 405);
        }
        if (sub === 'evidence' && method === 'POST') {
          const body = await readJsonBody(request);
          if (typeof body.title !== 'string' || !body.title.trim()) {
            throw new CaseError(400, 'INVALID_INPUT', 'Evidence title is required.');
          }
          const evidenceType = requireEnum(body.evidenceType, EVIDENCE_TYPES, 'evidenceType');
          const reqRows = await rest('GET', `navigator_case_requirements?select=id,matter_id,completion_state&id=eq.${requirementId}&limit=1`);
          const reqRow = Array.isArray(reqRows) ? reqRows[0] : null;
          if (!reqRow || reqRow.matter_id !== matterId) {
            throw new CaseError(400, 'INVALID_REFERENCE', 'Requirement does not belong to this matter.');
          }

          const actionId = body.actionId ? requireUuid(body.actionId, 'actionId') : null;
          if (actionId) {
            await assertBelongsToMatter(rest, 'navigator_case_actions', actionId, matterId, 'Action', {
              column: 'requirement_id',
              expected: requirementId,
            });
          }
          const evidenceItemId = body.evidenceItemId ? requireUuid(body.evidenceItemId, 'evidenceItemId') : null;
          if (evidenceItemId) {
            await assertBelongsToMatter(rest, 'navigator_evidence_items', evidenceItemId, matterId, 'Evidence item');
          }
          const documentId = body.documentId ? requireUuid(body.documentId, 'documentId') : null;
          if (documentId) {
            await assertBelongsToMatter(rest, 'navigator_documents', documentId, matterId, 'Document');
          }
          const documentVersionId = body.documentVersionId ? requireUuid(body.documentVersionId, 'documentVersionId') : null;
          if (documentVersionId) {
            await assertBelongsToMatter(
              rest,
              'navigator_document_versions',
              documentVersionId,
              matterId,
              'Document version',
              documentId ? { column: 'document_id', expected: documentId } : undefined,
            );
          }

          const created = await rest(
            'POST',
            'navigator_action_evidence_links?select=*',
            {
              matter_id: matterId,
              requirement_id: requirementId,
              action_id: actionId,
              evidence_item_id: evidenceItemId,
              document_id: documentId,
              document_version_id: documentVersionId,
              evidence_type: evidenceType,
              title: body.title.trim().slice(0, 500),
              notes: typeof body.notes === 'string' ? body.notes.slice(0, 2000) : null,
              attached_by_account_id: account.id,
            },
            'return=representation',
          );
          const row = Array.isArray(created) ? created[0] : created;
          if (!row?.id) throw new CaseError(503, 'CASE_DATABASE_UNAVAILABLE');
          if (reqRow.completion_state === 'NOT_STARTED') {
            await rest(
              'PATCH',
              `navigator_case_requirements?id=eq.${requirementId}&matter_id=eq.${matterId}`,
              { completion_state: 'IN_PROGRESS', updated_by_account_id: account.id, updated_at: new Date().toISOString() },
              'return=minimal',
            );
          }
          await logAuditEvent(rest, matterId, account.id, 'CASE_EVIDENCE_LINKED', { linkId: row.id, requirementId });
          return json(row);
        }
      }
    }

    // /actions/:actionId/complete|reopen
    if (subParts.length === 3 && subParts[0] === 'actions' && (subParts[2] === 'complete' || subParts[2] === 'reopen')) {
      if (method !== 'POST') return json({ code: 'METHOD_NOT_ALLOWED', error: 'Only POST is supported.' }, 405);
      const actionId = requireUuid(subParts[1], 'actionId');
      const completing = subParts[2] === 'complete';
      const updated = await rest(
        'PATCH',
        `navigator_case_actions?id=eq.${actionId}&matter_id=eq.${matterId}&select=*`,
        {
          status: completing ? 'COMPLETED' : 'IN_PROGRESS',
          completed_at: completing ? new Date().toISOString() : null,
          updated_by_account_id: account.id,
          updated_at: new Date().toISOString(),
        },
        'return=representation',
      );
      const row = Array.isArray(updated) ? updated[0] : null;
      if (!row?.id) throw new CaseError(404, 'NOT_FOUND', 'Action not found.');
      await logAuditEvent(rest, matterId, account.id, completing ? 'CASE_ACTION_COMPLETED' : 'CASE_ACTION_REOPENED', { actionId });
      return json(row);
    }

    // DELETE /evidence/:linkId
    if (subParts.length === 2 && subParts[0] === 'evidence') {
      if (method !== 'DELETE') return json({ code: 'METHOD_NOT_ALLOWED', error: 'Only DELETE is supported.' }, 405);
      const linkId = requireUuid(subParts[1], 'linkId');
      const existingRows = await rest(
        'GET',
        `navigator_action_evidence_links?select=id,matter_id,requirement_id&id=eq.${linkId}&limit=1`,
      );
      const existing = Array.isArray(existingRows) ? existingRows[0] : null;
      if (!existing || existing.matter_id !== matterId) {
        throw new CaseError(404, 'NOT_FOUND', 'Evidence link not found.');
      }
      await rest('DELETE', `navigator_action_evidence_links?id=eq.${linkId}&matter_id=eq.${matterId}`, undefined, 'return=minimal');
      await logAuditEvent(rest, matterId, account.id, 'CASE_EVIDENCE_UNLINKED', { linkId, requirementId: existing.requirement_id });
      return json({ success: true });
    }

    return json({ code: 'NOT_FOUND', error: 'Case-action route not found.' }, 404);
  } catch (error) {
    if (error instanceof CaseError) {
      return json(
        { code: error.code, error: error.message === error.code ? 'Case action request could not be completed.' : error.message },
        error.status,
      );
    }
    return json({ code: 'WORKSPACE_ERROR', error: 'Case-action workspace request could not be completed.' }, 503);
  }
}
