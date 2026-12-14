/**
 * Native Cloudflare routes for case items: analyzer synchronization, listing and parent notes.
 *
 * Trust rules:
 *  - the account and the case are checked by OWNER membership before any read or write;
 *  - every item's fingerprint and content hash are recomputed on the server, so a browser cannot
 *    attach a forged identity to a point;
 *  - the analysis mode, analysis id and document id come from the request envelope, not from each item;
 *  - repeating a sync of the same analysis is a no-op (navigator_case_analysis_syncs), and identical
 *    points are skipped by the unique key, so a retry after a network failure cannot duplicate them;
 *  - the sync path never writes parent_note, so a parent's correction is never overwritten.
 * The tables come from supabase/migrations_pending_approval/create_navigator_case_items.sql, which
 * has NOT been applied to the staging-named (production) database.
 */
import { CaseError, createRest, resolveActiveAccount, run, type CaseEnv, type Rest } from './_parent-cases';
import {
  contentHashOf,
  identityFingerprint,
  stableHash,
  type WorkspaceItem,
  type WorkspaceItemKind,
} from '../../src/utils/caseWorkspace/analysisToWorkspace';
import { ASSISTANT_ANALYSIS_ID, isAssistantSaveKind } from '../../shared/caseAssistant';
import { containsQuoteOnWordBoundaries } from '../../shared/quoteVerification';
import { verifyFirebaseRequest } from './_auth-check';
import { rateLimitRetryAfter, rateLimitSubject, rateLimitedResponse, type RateLimitRule } from './_rate-limit';

type Deps = Parameters<typeof run>[2];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ITEMS_PER_SYNC = 500;
const KINDS: WorkspaceItemKind[] = [
  'RIGHTS_CONCERN', 'PROCEDURAL_CONCERN', 'ALLEGATION', 'EVENT', 'PARTY', 'COURT_FILE_NUMBER', 'LEGAL_CHECK',
  'DISPUTED_STATEMENT', 'EVIDENCE_GAP', 'EVIDENCE_TO_GATHER', 'QUESTION_FOR_LAWYER', 'SUGGESTED_ACTION',
];

const invalid = (message: string) => new CaseError(400, 'INVALID_ITEM', message);

function bodyObject(body: unknown): Record<string, any> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new CaseError(400, 'INVALID_REQUEST', 'A JSON request body is required.');
  return body as Record<string, any>;
}

function boundedText(value: unknown, max: number, required: boolean): string | null {
  if (value === undefined || value === null || value === '') {
    if (required) throw invalid('A required text field is missing.');
    return null;
  }
  if (typeof value !== 'string') throw invalid('A text field has the wrong type.');
  const trimmed = value.trim();
  if (!trimmed && required) throw invalid('A required text field is empty.');
  if (trimmed.length > max) throw invalid('A text field is too long.');
  return trimmed || null;
}

function boundedInt(value: unknown, min: number): number | null {
  if (value === undefined || value === null) return null;
  if (!Number.isSafeInteger(value) || (value as number) < min) throw invalid('A number field is out of range.');
  return value as number;
}

/** Validates one incoming item. Identity fields are recomputed, never trusted from the browser. */
export function validateItem(raw: unknown, envelope: { analysisId: string; mode: 'basic' | 'deep'; documentId: string }) {
  const r = bodyObject(raw);
  if (!KINDS.includes(r.kind)) throw invalid('Unknown item kind.');
  const verification = r.verification;
  if (verification !== 'VERBATIM_IN_DOCUMENT' && verification !== 'ANALYZER_ASSERTION') throw invalid('Unknown verification.');
  const item = {
    kind: r.kind as WorkspaceItemKind,
    title: boundedText(r.title, 300, true) as string,
    description: boundedText(r.description, 4000, true) as string,
    quote: boundedText(r.quote, 2000, false),
    verification: verification as 'VERBATIM_IN_DOCUMENT' | 'ANALYZER_ASSERTION',
    date: boundedText(r.date, 100, false),
    location: {
      page: boundedInt(r.location?.page, 1),
      paragraph: boundedInt(r.location?.paragraph, 1),
      startOffset: boundedInt(r.location?.startOffset, 0),
      endOffset: boundedInt(r.location?.endOffset, 0),
    },
    legalReference: boundedText(r.legalReference, 300, false),
    suggestedAction: boundedText(r.suggestedAction, 2000, false),
    analyzerSeverity: boundedText(r.analyzerSeverity, 60, false),
    analysisMode: envelope.mode,
    analysisId: envelope.analysisId,
    documentId: envelope.documentId,
  } as Omit<WorkspaceItem, 'fingerprint' | 'contentHash'>;
  if (item.quote && item.verification !== 'VERBATIM_IN_DOCUMENT') throw invalid('A quotation must be marked verbatim.');
  if (item.verification === 'VERBATIM_IN_DOCUMENT' && !item.quote) throw invalid('A verbatim item needs its quotation.');
  return {
    ...item,
    fingerprint: identityFingerprint(item),
    contentHash: contentHashOf(item),
  };
}

export async function requireOwnedMatter(rest: Rest, accountId: string, matterId: string): Promise<void> {
  if (!UUID.test(matterId)) throw new CaseError(404, 'CASE_NOT_FOUND', 'Case not found.');
  const rows = await rest('GET',
    `navigator_matter_members?select=matter_id&matter_id=eq.${matterId}&account_id=eq.${accountId}&role=eq.OWNER&limit=2`);
  if (!Array.isArray(rows) || rows.length !== 1) throw new CaseError(404, 'CASE_NOT_FOUND', 'Case not found.');
}

function toRow(item: ReturnType<typeof validateItem>, matterId: string, accountId: string, conflictOf: string | null, documentRecordId: string | null) {
  return {
    matter_id: matterId,
    document_record_id: documentRecordId,
    account_id: accountId,
    kind: item.kind,
    title: item.title,
    description: item.description,
    quote: item.quote,
    verification: item.verification,
    event_date: item.date,
    page_number: item.location.page,
    paragraph_number: item.location.paragraph,
    start_offset: item.location.startOffset,
    end_offset: item.location.endOffset,
    legal_reference: item.legalReference,
    suggested_action: item.suggestedAction,
    analyzer_severity: item.analyzerSeverity,
    analysis_mode: item.analysisMode,
    analysis_id: item.analysisId,
    document_id: item.documentId,
    fingerprint: item.fingerprint,
    content_hash: item.contentHash,
    conflict_of: conflictOf,
  };
}

/**
 * Apply one analysis to a case. Returns counts. Safe to repeat: a second call for the same analysis
 * returns alreadySynced, and identical points never produce a second row.
 */
export async function syncAnalysis(rest: Rest, uid: string, email: string | null, matterId: string, body: Record<string, any>) {
  const analysisId = boundedText(body.analysisId, 120, true) as string;
  const documentId = boundedText(body.documentId, 200, true) as string;
  if (body.mode !== 'basic' && body.mode !== 'deep') throw new CaseError(400, 'INVALID_REQUEST', 'Analysis mode is not recognised.');
  if (!Array.isArray(body.items) || body.items.length > MAX_ITEMS_PER_SYNC) {
    throw new CaseError(400, 'INVALID_REQUEST', `A sync takes up to ${MAX_ITEMS_PER_SYNC} items.`);
  }
  const account = await resolveActiveAccount(rest, uid, email);
  await requireOwnedMatter(rest, account.id, matterId);

  const earlier = await rest('GET',
    `navigator_case_analysis_syncs?select=item_count,duplicate_count,conflict_count&matter_id=eq.${matterId}&analysis_id=eq.${encodeURIComponent(analysisId)}&limit=1`);
  if (Array.isArray(earlier) && earlier[0]) {
    return { alreadySynced: true, inserted: 0, duplicates: earlier[0].duplicate_count, conflicts: earlier[0].conflict_count };
  }

  const incoming = body.items.map((raw: unknown) => validateItem(raw, { analysisId, mode: body.mode, documentId }));
  const existing = (await rest('GET',
    `navigator_case_items?select=id,fingerprint,content_hash&matter_id=eq.${matterId}&limit=5000`)) as { id: string; fingerprint: string; content_hash: string }[];
  if (!Array.isArray(existing)) throw new CaseError(503, 'CASE_DATABASE_UNAVAILABLE');

  const sameIdentity = new Set(existing.map(r => `${r.fingerprint}|${r.content_hash}`));
  const firstByFingerprint = new Map<string, string>();
  for (const r of existing) if (!firstByFingerprint.has(r.fingerprint)) firstByFingerprint.set(r.fingerprint, r.id);

  const toInsert: Record<string, unknown>[] = [];
  let duplicates = 0;
  let conflicts = 0;
  const batch = new Set<string>();
  for (const item of incoming) {
    const key = `${item.fingerprint}|${item.contentHash}`;
    if (sameIdentity.has(key) || batch.has(key)) { duplicates += 1; continue; }
    batch.add(key);
    const other = firstByFingerprint.get(item.fingerprint);
    if (other) conflicts += 1;
    toInsert.push(toRow(item, matterId, account.id, other ?? null, null));
  }

  // Link each point to the live record with the same text key, if one exists (a point may precede its original).
  const documentKeys = [...new Set(toInsert.map(r => String(r.document_id)))];
  const recordByKey = new Map<string, string>();
  for (const key of documentKeys) {
    const rows = await rest('GET', `navigator_case_documents?select=id&matter_id=eq.${matterId}&point_key=eq.${encodeURIComponent(key)}&deleted_at=is.null&order=created_at.asc&limit=1`);
    if (Array.isArray(rows) && rows[0]?.id) recordByKey.set(key, rows[0].id);
  }
  for (const row of toInsert) row.document_record_id = recordByKey.get(String(row.document_id)) ?? null;

  if (toInsert.length > 0) {
    // The unique key (matter_id, fingerprint, content_hash) makes a concurrent duplicate a no-op.
    await rest('POST', 'navigator_case_items?on_conflict=matter_id,fingerprint,content_hash&select=id', toInsert,
      'resolution=ignore-duplicates,return=representation');
  }
  await rest('POST', 'navigator_case_analysis_syncs?on_conflict=matter_id,analysis_id', [{
    matter_id: matterId, analysis_id: analysisId, account_id: account.id,
    item_count: toInsert.length, duplicate_count: duplicates, conflict_count: conflicts,
  }], 'resolution=ignore-duplicates,return=minimal');
  return { alreadySynced: false, inserted: toInsert.length, duplicates, conflicts };
}

export function handleAnalysisSync(request: Request, env: CaseEnv, matterId: string, deps: Deps = {}): Promise<Response> {
  return withBody(request, env, deps, (rest, uid, email, body) => syncAnalysis(rest, uid, email, matterId, body));
}

export async function listItems(rest: Rest, uid: string, email: string | null, matterId: string) {
  const account = await resolveActiveAccount(rest, uid, email);
  await requireOwnedMatter(rest, account.id, matterId);
  const rows = await rest('GET',
    `navigator_case_items?select=id,kind,title,description,quote,verification,event_date,page_number,paragraph_number,start_offset,end_offset,legal_reference,suggested_action,analyzer_severity,analysis_mode,analysis_id,document_id,fingerprint,content_hash,conflict_of,parent_note,parent_status,created_at&matter_id=eq.${matterId}&account_id=eq.${account.id}&order=created_at.asc&limit=1000`);
  if (!Array.isArray(rows)) throw new CaseError(503, 'CASE_DATABASE_UNAVAILABLE');
  return { items: rows.map(mapItemRow) };
}

export function mapItemRow(r: any) {
  return {
    id: r.id,
    kind: r.kind,
    title: r.title,
    description: r.description,
    quote: r.quote ?? null,
    verification: r.verification,
    date: r.event_date ?? null,
    location: { page: r.page_number ?? null, paragraph: r.paragraph_number ?? null, startOffset: r.start_offset ?? null, endOffset: r.end_offset ?? null },
    legalReference: r.legal_reference ?? null,
    suggestedAction: r.suggested_action ?? null,
    analyzerSeverity: r.analyzer_severity ?? null,
    analysisMode: r.analysis_mode,
    analysisId: r.analysis_id,
    documentId: r.document_id,
    conflictOf: r.conflict_of ?? null,
    parentNote: r.parent_note ?? null,
    parentStatus: r.parent_status ?? null,
    createdAt: r.created_at,
  };
}

export function handleListItems(request: Request, env: CaseEnv, matterId: string, deps: Deps = {}): Promise<Response> {
  return run(request, env, deps, (rest, uid, email) => listItems(rest, uid, email, matterId));
}

/** Parent note on one item. Writes only parent_note and updated_at; the analysis fields stay as analysed. */
const PARENT_STATUSES = ['completed', 'disputed', 'outstanding', 'not_applicable'] as const;

/**
 * Parent's note and/or status on one item. Only the fields present in the body are written, so
 * saving a note never changes the status and the reverse. The analysis fields are never written.
 */
export async function setParentNote(rest: Rest, uid: string, email: string | null, matterId: string, itemId: string, body: Record<string, any>) {
  if (!UUID.test(itemId)) throw new CaseError(404, 'ITEM_NOT_FOUND', 'Item not found.');
  const patch: Record<string, unknown> = {};
  if ('parentNote' in body) {
    patch.parent_note = body.parentNote === null ? null : boundedText(body.parentNote, 1000, false);
  }
  if ('parentStatus' in body) {
    if (body.parentStatus !== null && !(PARENT_STATUSES as readonly string[]).includes(body.parentStatus)) {
      throw new CaseError(400, 'INVALID_REQUEST', 'Unknown status.');
    }
    patch.parent_status = body.parentStatus;
  }
  if (Object.keys(patch).length === 0) throw new CaseError(400, 'INVALID_REQUEST', 'Nothing to save.');
  const account = await resolveActiveAccount(rest, uid, email);
  await requireOwnedMatter(rest, account.id, matterId);
  const updated = await rest('PATCH',
    `navigator_case_items?id=eq.${itemId}&matter_id=eq.${matterId}&account_id=eq.${account.id}&select=*`,
    { ...patch, updated_at: new Date().toISOString() }, 'return=representation');
  const row = Array.isArray(updated) ? updated[0] : null;
  if (!row?.id) throw new CaseError(404, 'ITEM_NOT_FOUND', 'Item not found.');
  return { item: mapItemRow(row) };
}

export function handleSetParentNote(request: Request, env: CaseEnv, matterId: string, itemId: string, deps: Deps = {}): Promise<Response> {
  return withBody(request, env, deps, (rest, uid, email, body) => setParentNote(rest, uid, email, matterId, itemId, body));
}

async function withBody(request: Request, env: CaseEnv, deps: Deps, action: (rest: Rest, uid: string, email: string | null, body: Record<string, any>) => Promise<unknown>, status = 200) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ code: 'INVALID_REQUEST', error: 'A JSON request body is required.' }, { status: 400, headers: { 'Cache-Control': 'no-store' } });
  }
  return run(request, env, deps, (rest, uid, email) => action(rest, uid, email, bodyObject(body)), status);
}

// ---------------------------------------------------------------------------------------------------------
// Entries the parent saves from the Case Assistant

/** Saves per account per minute. Each save is a small database write, never a model call. */
export const ASSISTANT_SAVE_RATE_LIMIT: RateLimitRule = { limit: 30, windowMs: 60_000 };
const DOC_KEY = /^doc-[0-9a-f]{8}$/;
const NOT_CHECKED_NOTE = 'Passage the assistant pointed to (not yet checked word for word against a stored copy of the document)';

/** Reads stored document text by its server-built storage path. */
export interface TextReader { get(key: string): Promise<Response | null> }

/**
 * True when the quotation is in the case's own copy of the document, or inside a quotation the analysis already
 * verified for that document. The browser's word is never enough to mark a passage as verbatim.
 */
async function quoteIsInCase(rest: Rest, reader: TextReader | null, accountId: string, matterId: string, documentKey: string, quote: string): Promise<boolean> {
  const verified = await rest('GET',
    `navigator_case_items?select=quote&matter_id=eq.${matterId}&account_id=eq.${accountId}&document_id=eq.${encodeURIComponent(documentKey)}&verification=eq.VERBATIM_IN_DOCUMENT&limit=1000`);
  if (Array.isArray(verified) && verified.some((r: any) => typeof r.quote === 'string' && containsQuoteOnWordBoundaries(r.quote, quote))) return true;
  if (!reader) return false;
  // Records saved before point_key existed are matched by the key of their extracted text.
  const docs = await rest('GET',
    `navigator_case_documents?select=text_storage_path,point_key&matter_id=eq.${matterId}&account_id=eq.${accountId}&deleted_at=is.null&order=created_at.desc&limit=50`);
  if (!Array.isArray(docs)) return false;
  const candidates = docs.filter((d: any) => d?.text_storage_path && (d.point_key === documentKey || !d.point_key)).slice(0, 12);
  for (const d of candidates) {
    try {
      const res = await reader.get(String(d.text_storage_path));
      if (!res) continue;
      const body = await res.text();
      if (d.point_key !== documentKey && `doc-${stableHash(body.trim())}` !== documentKey) continue;
      if (containsQuoteOnWordBoundaries(body, quote)) return true;
    } catch {
      // An unreadable copy counts as unchecked, never as verified.
    }
  }
  return false;
}

/**
 * One entry the parent chose to keep from the assistant. Stored as an ANALYZER_ASSERTION unless the quotation is
 * found in the case's own copy of the document. Saving the same entry twice returns the first one.
 */
export async function createAssistantItem(rest: Rest, reader: TextReader | null, uid: string, email: string | null, matterId: string, body: Record<string, any>) {
  if (!isAssistantSaveKind(body.kind)) throw invalid('This kind of entry cannot be saved from the assistant.');
  const title = boundedText(body.title, 300, true) as string;
  let description = boundedText(body.details, 3000, true) as string;
  const rawQuote = boundedText(body.quote, 600, false);
  const date = boundedText(body.date, 100, false);
  const page = boundedInt(body.page, 1);
  const documentKey = typeof body.documentKey === 'string' && DOC_KEY.test(body.documentKey) ? body.documentKey : null;
  const sourceName = boundedText(body.documentName, 255, false);

  const account = await resolveActiveAccount(rest, uid, email);
  await requireOwnedMatter(rest, account.id, matterId);

  let quote: string | null = null;
  if (rawQuote && documentKey && await quoteIsInCase(rest, reader, account.id, matterId, documentKey, rawQuote)) quote = rawQuote;
  if (rawQuote && !quote) description = `${description}\n\n${NOT_CHECKED_NOTE}: "${rawQuote}"`;
  if (sourceName) description = `${description}\n\nSource: ${sourceName}${page ? `, page ${page}` : ''}.`;
  description = description.slice(0, 4000);

  const base = {
    kind: body.kind as WorkspaceItemKind,
    title,
    description,
    quote,
    verification: (quote ? 'VERBATIM_IN_DOCUMENT' : 'ANALYZER_ASSERTION') as WorkspaceItem['verification'],
    date,
    location: { page, paragraph: null, startOffset: null, endOffset: null },
    legalReference: null,
    suggestedAction: null,
    analyzerSeverity: null,
    // The column allows only basic or deep. Assistant entries are told apart by analysis_id.
    analysisMode: 'basic' as const,
    analysisId: ASSISTANT_ANALYSIS_ID,
    documentId: documentKey ?? ASSISTANT_ANALYSIS_ID,
  };
  const item = { ...base, fingerprint: identityFingerprint(base), contentHash: contentHashOf(base) };

  let recordId: string | null = null;
  if (documentKey) {
    const rows = await rest('GET', `navigator_case_documents?select=id&matter_id=eq.${matterId}&account_id=eq.${account.id}&point_key=eq.${encodeURIComponent(documentKey)}&deleted_at=is.null&order=created_at.asc&limit=1`);
    if (Array.isArray(rows) && rows[0]?.id) recordId = rows[0].id;
  }
  const inserted = await rest('POST', 'navigator_case_items?on_conflict=matter_id,fingerprint,content_hash&select=*',
    [toRow(item as ReturnType<typeof validateItem>, matterId, account.id, null, recordId)], 'resolution=ignore-duplicates,return=representation');
  if (Array.isArray(inserted) && inserted[0]?.id) return { item: mapItemRow(inserted[0]), duplicate: false };
  const existing = await rest('GET',
    `navigator_case_items?select=*&matter_id=eq.${matterId}&account_id=eq.${account.id}&fingerprint=eq.${item.fingerprint}&content_hash=eq.${item.contentHash}&limit=1`);
  if (Array.isArray(existing) && existing[0]?.id) return { item: mapItemRow(existing[0]), duplicate: true };
  throw new CaseError(503, 'CASE_DATABASE_UNAVAILABLE');
}

export async function handleCreateAssistantItem(
  request: Request,
  env: CaseEnv,
  matterId: string,
  deps: Deps & { reader?: TextReader | null; now?: () => number } = {},
): Promise<Response> {
  const authenticate = deps.authenticate || verifyFirebaseRequest;
  const identity = await authenticate(request, env);
  if (identity.status === 'verified') {
    const retry = rateLimitRetryAfter('assistantSave', rateLimitSubject(request, identity.uid), ASSISTANT_SAVE_RATE_LIMIT, deps.now ? deps.now() : Date.now());
    if (retry) return rateLimitedResponse(retry);
  }
  let reader = deps.reader;
  if (reader === undefined) {
    try {
      const { supabaseObjectStore } = await import('./_case-documents');
      reader = supabaseObjectStore(env, deps.fetcher || fetch);
    } catch {
      reader = null;
    }
  }
  // The identity is already known; reuse it so the token is checked once.
  const once: Deps = { ...deps, authenticate: (async () => identity) as unknown as typeof verifyFirebaseRequest };
  return withBody(request, env, once, (rest, uid, email, body) => createAssistantItem(rest, reader ?? null, uid, email, matterId, body), 201);
}
