/**
 * Case-wide Final Case Assessment, built from the matter's own stored documents.
 *
 * Paid-path rules (the reviewed reference is final-case-assessment.ts):
 *  - only a verified Firebase identity, a verified Pro session, and the matter's OWNER may request it;
 *  - the attempt is CLAIMED in the database before any credit is reserved, so two simultaneous requests
 *    cannot both reserve for the same source set;
 *  - a credit is released and the claim marked failed if anything fails before the report is saved;
 *  - the credit is finalized only after the validated report is saved; a saved-but-unfinalized report is
 *    finalized on the next request, never regenerated;
 *  - a completed report for the same source set is returned without a new charge.
 *
 * Sources come only from live documents of this matter and this account.
 */
import { verifyFirebaseRequest } from './_auth-check';
import { CaseError, createRest, resolveActiveAccount, type CaseEnv, type Rest } from './_parent-cases';
import { requireOwnedMatter } from './_case-items';
import { supabaseObjectStore, type ObjectStore } from './_case-documents';
import { readVerifiedPaidSession } from './_supabase-paid-session';
import { reserveVerifiedPaidCredit, type CreditRpc } from './_paid-credit-reservation';
import { finalizePaidReservation, releasePaidReservation } from './_paid-credit-lifecycle';
import { createStagingCreditRpc } from './_staging-credit-rpc';
import { createCloudflareGenerateFn, type ModelAdapterEnv } from './_analyzer-model-adapter';
import { DEFAULT_FORENSIC_MODEL } from '../../api/services/analyzerModels';
import type { GenerateFn } from '../../api/services/analyzerSections';
import { extractSessionId } from './analyze';
import { buildSourcePacket, type CaseDocumentText, type SourcePacket } from '../../src/utils/caseWorkspace/caseSourcePacket';
import {
  AssessmentRejected, buildCaseAssessmentRequest, buildParentView, buildProfessionalView,
  validateCaseAssessment, type CaseAssessmentSections,
} from '../../src/utils/caseWorkspace/caseAssessment';

export type AssessmentEnv = CaseEnv & ModelAdapterEnv & { ANALYZER_ENABLED?: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REQUEST_ID = /^[A-Za-z0-9_-]{8,128}$/;
/** Matches the credit reservation TTL: a claim older than this is treated as abandoned. */
export const STALE_CLAIM_MS = 15 * 60_000;
const MAX_SOURCE_CHARS = 400_000;
const MAX_DOCUMENTS = 60;

export interface CaseAssessmentDeps {
  fetcher?: typeof fetch;
  authenticate?: typeof verifyFirebaseRequest;
  readPaidSession?: typeof readVerifiedPaidSession;
  store?: ObjectStore;
  rpc?: CreditRpc;
  generate?: GenerateFn;
}

/** What is saved for one assessment. The packet is kept so the two views can be rebuilt later. */
export interface StoredReport {
  matterId: string;
  createdAt: string;
  sections: CaseAssessmentSections;
  packet: SourcePacket;
  documentsWithoutText: string[];
}

interface Row {
  id: string;
  status: 'running' | 'generated' | 'completed' | 'failed';
  request_id: string | null;
  session_id: string | null;
  reservation_id: string | null;
  report: StoredReport | null;
  updated_at: string;
}

const reply = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });

function fail(error: unknown) {
  if (error instanceof CaseError) {
    return reply({ code: error.code, error: error.message, retryable: error.status >= 500 }, error.status);
  }
  return reply({ code: 'ASSESSMENT_UNAVAILABLE', error: 'The assessment could not be completed. Retry safely.', retryable: true }, 503);
}

/** SHA-256 of the exact source set, so a changed document, page, paragraph or name is a new assessment. */
export async function packetDigest(packet: SourcePacket): Promise<string> {
  const payload = JSON.stringify(packet.sources.map(s => [s.documentId, s.document, s.page, s.paragraph, s.text]));
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload));
  return [...new Uint8Array(hash)].map(b => b.toString(16).padStart(2, '0')).join('');
}

/** Live documents of this matter that have readable text. Documents without text are reported, not hidden. */
async function loadSources(rest: Rest, store: ObjectStore, accountId: string, matterId: string) {
  const live = await rest('GET',
    `navigator_case_documents?select=id,filename,text_storage_path&matter_id=eq.${matterId}&account_id=eq.${accountId}&deleted_at=is.null&order=created_at.asc&limit=${MAX_DOCUMENTS}`);
  if (!Array.isArray(live)) throw new CaseError(503, 'CASE_DATABASE_UNAVAILABLE');
  const docs: CaseDocumentText[] = [];
  const withoutText: string[] = [];
  let chars = 0;
  for (const row of live) {
    if (!row.text_storage_path) { withoutText.push(row.filename); continue; }
    const object = await store.get(row.text_storage_path);
    if (!object) { withoutText.push(row.filename); continue; }
    const text = await object.text();
    chars += text.length;
    if (chars > MAX_SOURCE_CHARS) throw new CaseError(422, 'SOURCE_SET_TOO_LARGE', 'These documents are too large for one assessment.');
    docs.push({ documentId: row.id, documentName: row.filename, extractedText: text });
  }
  return { docs, withoutText };
}

async function readRow(rest: Rest, accountId: string, matterId: string, digest: string): Promise<Row | null> {
  const rows = await rest('GET',
    `navigator_case_assessments?select=*&matter_id=eq.${matterId}&account_id=eq.${accountId}&packet_fingerprint=eq.${digest}&limit=1`);
  if (!Array.isArray(rows)) throw new CaseError(503, 'CASE_DATABASE_UNAVAILABLE');
  return rows[0] ?? null;
}

async function setRow(rest: Rest, accountId: string, rowId: string, patch: Record<string, unknown>) {
  await rest('PATCH', `navigator_case_assessments?id=eq.${rowId}&account_id=eq.${accountId}&select=id`,
    { ...patch, updated_at: new Date().toISOString() }, 'return=representation');
}

/** Moves a row only from the status it is expected to hold. Returns whether this call made the move. */
async function moveRow(rest: Rest, accountId: string, rowId: string, from: string, patch: Record<string, unknown>): Promise<boolean> {
  const won = await rest('PATCH',
    `navigator_case_assessments?id=eq.${rowId}&account_id=eq.${accountId}&status=eq.${from}&select=id`,
    { ...patch, updated_at: new Date().toISOString() }, 'return=representation');
  return Array.isArray(won) && won.length === 1;
}

/**
 * Operational exceptions. A report that is saved but cannot be legitimately settled is still delivered to its
 * owner, and the processing cost is recorded here, once per report (unique on assessment_id). An account that
 * reaches SETTLEMENT_EXCEPTION_LIMIT exceptions in the window cannot start a new assessment until reviewed, so
 * exceptions cannot be used to obtain repeated free reports. Saved reports stay readable.
 */
export const SETTLEMENT_EXCEPTION_LIMIT = 2;
export const SETTLEMENT_EXCEPTION_WINDOW_MS = 30 * 24 * 60 * 60_000;

async function recordException(rest: Rest, accountId: string, matterId: string, assessmentId: string, reason: string) {
  await rest('POST', 'navigator_settlement_exceptions?on_conflict=assessment_id&select=id',
    { account_id: accountId, matter_id: matterId, assessment_id: assessmentId, reason, recorded_at: new Date().toISOString() },
    'resolution=ignore-duplicates,return=representation');
}

async function recentExceptionCount(rest: Rest, accountId: string): Promise<number> {
  const since = new Date(Date.now() - SETTLEMENT_EXCEPTION_WINDOW_MS).toISOString();
  const rows = await rest('GET',
    `navigator_settlement_exceptions?select=id&account_id=eq.${accountId}&recorded_at=gte.${since}&limit=${SETTLEMENT_EXCEPTION_LIMIT}`);
  if (!Array.isArray(rows)) throw new CaseError(503, 'CASE_DATABASE_UNAVAILABLE');
  return rows.length;
}

/**
 * Settles the credit of a saved report (status generated). The report is never regenerated, and the ledger's
 * finalize takes the credit at most once. The row then moves generated -> completed by compare-and-set.
 *  - consumed: charged once, as intended.
 *  - released or missing: no credit was taken. The report is delivered, and the cost is recorded as an exception.
 *  - unavailable: the ledger cannot answer now. The report is delivered marked pending, the cost is recorded as an
 *    exception, and the next read or retry settles it. Nothing is charged twice.
 */
async function settleGenerated(
  rest: Rest, accountId: string, matterId: string,
  row: { id: string; session_id?: string | null; request_id?: string | null }, rpc: CreditRpc,
): Promise<'completed' | 'pending'> {
  const settled = await finalizePaidReservation(row.session_id ?? '', row.request_id ?? '', rpc);
  if (settled.status === 'unavailable') {
    await recordException(rest, accountId, matterId, row.id, 'settlement-unavailable');
    return 'pending';
  }
  if (settled.status !== 'consumed') {
    await recordException(rest, accountId, matterId, row.id, `reservation-${settled.status}`);
  }
  await moveRow(rest, accountId, row.id, 'generated', { status: 'completed' });
  return 'completed';
}

const inProgress = () => new CaseError(409, 'ASSESSMENT_IN_PROGRESS', 'This assessment is already being prepared. Check again shortly.');

/**
 * Claims the attempt before any credit is reserved. Creation is guarded by the table's unique
 * (matter, packet) constraint; reclaiming a failed or abandoned row is a compare-and-set, so only one
 * request can win.
 */
async function claimAttempt(
  rest: Rest, accountId: string, matterId: string, digest: string, latest: Row | null,
  claim: { requestId: string; sessionId: string; sourceCount: number },
): Promise<string> {
  const now = new Date();
  if (!latest) {
    let inserted: unknown;
    try {
      inserted = await rest('POST', 'navigator_case_assessments?select=id', {
        matter_id: matterId, account_id: accountId, packet_fingerprint: digest, status: 'running',
        request_id: claim.requestId, session_id: claim.sessionId, source_count: claim.sourceCount,
        updated_at: now.toISOString(),
      }, 'return=representation');
    } catch {
      // The unique constraint refused a concurrent creator.
      throw inProgress();
    }
    const row = Array.isArray(inserted) ? inserted[0] : null;
    if (!row?.id) throw inProgress();
    return row.id as string;
  }
  const cutoff = new Date(now.getTime() - STALE_CLAIM_MS).toISOString();
  const won = await rest('PATCH',
    `navigator_case_assessments?id=eq.${latest.id}&account_id=eq.${accountId}` +
    `&or=(status.eq.failed,and(status.eq.running,updated_at.lt.${cutoff}))&select=id`,
    { status: 'running', request_id: claim.requestId, session_id: claim.sessionId, reservation_id: null, report: null, source_count: claim.sourceCount, updated_at: now.toISOString() },
    'return=representation');
  if (!Array.isArray(won) || won.length !== 1) throw inProgress();
  return latest.id;
}

function views(report: StoredReport) {
  return {
    createdAt: report.createdAt,
    parent: buildParentView(report.sections, report.packet),
    professional: buildProfessionalView(report.sections, report.packet),
    sourceCount: report.packet.sources.length,
    documentsWithoutText: report.documentsWithoutText,
    unpaginated: report.packet.unpaginated,
  };
}

function stripFence(text: string): string {
  return text.replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/i, '');
}

export async function handleRequestCaseAssessment(
  request: Request, env: AssessmentEnv, matterId: string, deps: CaseAssessmentDeps = {},
): Promise<Response> {
  const fetcher = deps.fetcher || fetch;
  let rest: Rest | null = null;
  let accountId = '';
  let claim: { rowId: string; requestId: string; sessionId: string } | null = null;
  let reservationId: string | null = null;
  let rpc: CreditRpc | null = null;
  let generated = false;
  try {
    if (env.ANALYZER_ENABLED !== 'true') throw new CaseError(503, 'ANALYZER_DISABLED', 'Assessments are not available right now.');
    if (!UUID.test(matterId)) throw new CaseError(404, 'CASE_NOT_FOUND', 'Case not found.');
    const auth = await (deps.authenticate || verifyFirebaseRequest)(request, env);
    if (auth.status !== 'verified') {
      throw new CaseError(auth.status === 'denied' ? 401 : 503, 'SIGN_IN_REQUIRED', 'Sign in to request an assessment.');
    }
    const sessionId = extractSessionId(request.headers.get('X-PS-Session'));
    if (!sessionId) throw new CaseError(403, 'ENTITLEMENT_REQUIRED', 'An assessment needs an active plan.');
    const paid = await (deps.readPaidSession || readVerifiedPaidSession)(env, auth.uid, sessionId, fetcher);
    if (paid.status === 'unavailable') {
      throw new CaseError(503, 'ENTITLEMENT_UNAVAILABLE', 'Your plan could not be checked. Nothing was charged. Try again shortly.');
    }
    if (paid.status !== 'verified' || paid.session.tier !== 'Pro') {
      throw new CaseError(403, 'ENTITLEMENT_REQUIRED', 'An assessment needs an active plan.');
    }

    const body = await request.json().catch(() => null) as { requestId?: unknown } | null;
    if (!body || typeof body.requestId !== 'string' || !REQUEST_ID.test(body.requestId)) {
      throw new CaseError(400, 'INVALID_REQUEST', 'A request identifier is required.');
    }
    const requestId = body.requestId;

    rest = createRest(env, fetcher);
    const account = await resolveActiveAccount(rest, auth.uid, auth.email ?? null);
    accountId = account.id;
    await requireOwnedMatter(rest, accountId, matterId);

    const store = deps.store || supabaseObjectStore(env, fetcher);
    const { docs, withoutText } = await loadSources(rest, store, accountId, matterId);
    const packet = buildSourcePacket(docs);
    if (packet.sources.length === 0) throw new CaseError(422, 'NO_SOURCE_TEXT', 'Add a document with readable text to the case first.');
    const digest = await packetDigest(packet);
    const latest = await readRow(rest, accountId, matterId, digest);

    // Finished for this exact source set: return it. No new charge.
    if (latest?.status === 'completed' && latest.report) {
      return reply({ reused: true, ...views(latest.report) });
    }
    // Saved but not yet settled: settle it. Never regenerate.
    if (latest?.status === 'generated' && latest.report) {
      rpc = deps.rpc || createStagingCreditRpc(env, fetcher);
      const state = await settleGenerated(rest, accountId, matterId, latest as { id: string; session_id?: string; request_id?: string }, rpc);
      return reply({ reused: true, pendingSettlement: state === 'pending', ...views(latest.report) });
    }
    // Another request is working on this now, and its claim has not gone stale.
    if (latest?.status === 'running' && Date.now() - Date.parse(latest.updated_at) < STALE_CLAIM_MS) throw inProgress();

    // A stale claim may still hold a reservation from an attempt that stopped part way. Release it before the
    // new attempt reserves, so no one holds two units. If the release cannot be confirmed, do not reclaim.
    if (latest?.status === 'running' && latest.reservation_id) {
      rpc = deps.rpc || createStagingCreditRpc(env, fetcher);
      const released = await releasePaidReservation(latest.session_id ?? '', latest.request_id ?? '', latest.reservation_id, rpc);
      if (released.status === 'unavailable') {
        throw new CaseError(503, 'ALLOWANCE_UNAVAILABLE', 'An earlier attempt could not be closed yet. Nothing was charged. Try again shortly.');
      }
    }

    // Accounts with too many unresolved settlement exceptions cannot start new work. Nothing is reserved.
    if ((await recentExceptionCount(rest, accountId)) >= SETTLEMENT_EXCEPTION_LIMIT) {
      throw new CaseError(403, 'SETTLEMENT_REVIEW_REQUIRED',
        'New assessments are paused for this account while a billing check is completed. Saved reports are still available. Nothing was charged.');
    }

    // 1. Claim the attempt (no credit yet).
    const rowId = await claimAttempt(rest, accountId, matterId, digest, latest, { requestId, sessionId, sourceCount: packet.sources.length });
    claim = { rowId, requestId, sessionId };

    // 2. Reserve the credit for this claim.
    rpc = deps.rpc || createStagingCreditRpc(env, fetcher);
    const credit = await reserveVerifiedPaidCredit(paid.session, 'forensic', requestId, rpc);
    if (credit.status === 'limit') throw new CaseError(402, 'ALLOWANCE_USED', 'You have used this month\'s assessments. Nothing was charged.');
    if (credit.status === 'denied') throw new CaseError(403, 'ENTITLEMENT_REQUIRED', 'An assessment needs an active plan.');
    if (credit.status === 'unavailable') throw new CaseError(503, 'ALLOWANCE_UNAVAILABLE', 'Your allowance could not be checked. Nothing was charged. Try again shortly.');
    if (credit.status !== 'reserved' || !credit.reservation_id) throw inProgress();
    reservationId = credit.reservation_id;
    await setRow(rest, accountId, rowId, { reservation_id: reservationId });

    // 3. Generate from the case's own sources only.
    const generate = deps.generate || createCloudflareGenerateFn(env, fetcher);
    const prompt = buildCaseAssessmentRequest(packet);
    const result = await generate({
      system: prompt.system,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt.user }] }],
      max_tokens: 8000, timeoutMs: 90000, retries: 0, allowTruncated: true,
      requestId, stage: 'case_assessment', mode: 'full',
    }, DEFAULT_FORENSIC_MODEL);
    if (result.stopReason === 'max_tokens') throw new CaseError(502, 'ASSESSMENT_OUTPUT_LIMIT', 'The assessment was too long to finish. Nothing was charged.');

    // 4. Validate every citation and quotation against the packet before anything is saved.
    let sections: CaseAssessmentSections;
    try {
      sections = validateCaseAssessment(JSON.parse(stripFence(result.text)), packet);
    } catch (error) {
      if (error instanceof AssessmentRejected || error instanceof SyntaxError) {
        throw new CaseError(502, 'INVALID_ASSESSMENT', 'The assessment failed its source checks. Nothing was charged.');
      }
      throw error;
    }

    // 5. Save, then settle the credit. A saved report is never regenerated if settlement fails.
    const report: StoredReport = { matterId, createdAt: new Date().toISOString(), sections, packet, documentsWithoutText: withoutText };
    await setRow(rest, accountId, rowId, { status: 'generated', report });
    generated = true;
    const state = await settleGenerated(rest, accountId, matterId, { id: rowId, session_id: sessionId, request_id: requestId }, rpc);
    return reply({ reused: false, pendingSettlement: state === 'pending', ...views(report) });
  } catch (error) {
    if (claim && rest && !generated) {
      if (reservationId && rpc) {
        await releasePaidReservation(claim.sessionId, claim.requestId, reservationId, rpc).catch(() => undefined);
      }
      await setRow(rest, accountId, claim.rowId, { status: 'failed', report: null }).catch(() => undefined);
    }
    return fail(error);
  }
}

/** The latest completed assessment for this matter, owner only. */
export async function handleGetCaseAssessment(
  request: Request, env: AssessmentEnv, matterId: string, deps: CaseAssessmentDeps = {},
): Promise<Response> {
  const fetcher = deps.fetcher || fetch;
  try {
    if (!UUID.test(matterId)) throw new CaseError(404, 'CASE_NOT_FOUND', 'Case not found.');
    const auth = await (deps.authenticate || verifyFirebaseRequest)(request, env);
    if (auth.status !== 'verified') {
      throw new CaseError(auth.status === 'denied' ? 401 : 503, 'SIGN_IN_REQUIRED', 'Sign in to view assessments.');
    }
    const rest = createRest(env, fetcher);
    const account = await resolveActiveAccount(rest, auth.uid, auth.email ?? null);
    await requireOwnedMatter(rest, account.id, matterId);
    // A saved report is shown even while its credit is still being confirmed, so a failed settlement never hides
    // a report the customer has already paid for. Settling it here is the same idempotent step a retry would take.
    const rows = await rest('GET',
      `navigator_case_assessments?select=*&matter_id=eq.${matterId}&account_id=eq.${account.id}&status=in.(completed,generated)&order=updated_at.desc&limit=1`);
    if (!Array.isArray(rows)) throw new CaseError(503, 'CASE_DATABASE_UNAVAILABLE');
    const row = rows[0] as (Row & { report?: StoredReport; status: string }) | undefined;
    if (!row?.report) return reply({ report: null });
    if (row.status === 'generated') {
      const rpc = deps.rpc || createStagingCreditRpc(env, fetcher);
      const state = await settleGenerated(rest, account.id, matterId, row as { id: string; session_id?: string; request_id?: string }, rpc);
      return reply({ reused: true, pendingSettlement: state !== 'completed', ...views(row.report) });
    }
    return reply({ reused: true, ...views(row.report) });
  } catch (error) {
    return fail(error);
  }
}
