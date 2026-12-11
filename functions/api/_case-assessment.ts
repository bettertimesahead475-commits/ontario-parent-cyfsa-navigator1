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
 * The owner supplies selected, readable Binder files or uses existing server documents, never both implicitly.
 */
import { verifyFirebaseRequest } from './_auth-check';
import { CaseError, createRest, resolveActiveAccount, type Rest } from './_parent-cases';
import { requireOwnedMatter } from './_case-items';
import {
  boundedAssessmentBody, browserSources, loadBrowserReport, recoveryKey, saveBrowserReport,
  type BrowserAssessmentEnv, type BrowserReportPointer,
} from './_case-assessment-browser';
import { supabaseObjectStore, type ObjectStore } from './_case-documents';
import { readVerifiedPaidSession } from './_supabase-paid-session';
import { reserveVerifiedPaidCredit, type CreditRpc } from './_paid-credit-reservation';
import { finalizePaidReservation, releasePaidReservation } from './_paid-credit-lifecycle';
import { createStagingCreditRpc } from './_staging-credit-rpc';
import {
  canonicalDocumentId, finalizeFreeReservation, releaseFreeReservation, reserveFreeFinalReport, type FreeTrialEnv,
} from './_free-trial';
import { createCloudflareGenerateFn, type ModelAdapterEnv } from './_analyzer-model-adapter';
import { DEFAULT_FORENSIC_MODEL } from '../../api/services/analyzerModels';
import type { GenerateFn } from '../../api/services/analyzerSections';
import { extractSessionId } from './analyze';
import { buildSourcePacket, type CaseDocumentText, type SourcePacket } from '../../src/utils/caseWorkspace/caseSourcePacket';
import {
  AssessmentRejected, buildCaseAssessmentRequest, buildParentView, buildProfessionalView,
  validateCaseAssessment, type CaseAssessmentSections,
} from '../../src/utils/caseWorkspace/caseAssessment';

export type AssessmentEnv = BrowserAssessmentEnv & ModelAdapterEnv & FreeTrialEnv & { ANALYZER_ENABLED?: string };

/** session_id of an attempt paid by the free demonstration's single-document Final Report, not by a plan. */
export const FREE_DEMO_SESSION = 'free-demo';

const settleCredit = (row: { session_id?: string | null; request_id?: string | null; reservation_id?: string | null }, rpc: CreditRpc) =>
  row.session_id === FREE_DEMO_SESSION
    ? finalizeFreeReservation('', row.request_id ?? '', row.reservation_id, rpc)
    : finalizePaidReservation(row.session_id ?? '', row.request_id ?? '', rpc);

const releaseCredit = (sessionId: string, requestId: string, reservationId: string, rpc: CreditRpc) =>
  sessionId === FREE_DEMO_SESSION
    ? releaseFreeReservation('', requestId, reservationId, rpc)
    : releasePaidReservation(sessionId, requestId, reservationId, rpc);

const FREE_REFUSALS: Record<string, [number, string, string]> = {
  limit: [402, 'FREE_FINAL_REPORT_USED', 'Your free Final Report has been used. Purchase a plan for more assessments. Nothing was charged.'],
  consumed: [402, 'FREE_FINAL_REPORT_USED', 'Your free Final Report has been used. Purchase a plan for more assessments. Nothing was charged.'],
  other_document: [402, 'FREE_DEMO_OTHER_DOCUMENT', 'Your free Final Report covers your demonstration document only, and this is a different document. Purchase a plan to assess it. Nothing was charged.'],
  demo_not_started: [403, 'FREE_DEMO_NOT_STARTED', 'Run your free Quick Review or Forensic Deep Scan on this document first. Its free Final Report is then available here. Nothing was charged.'],
  email_unverified: [403, 'EMAIL_UNVERIFIED', 'Verify your email address to use the free demonstration. Nothing was charged.'],
  ip_limit: [429, 'FREE_TRIAL_IP_LIMIT', 'Too many free requests from this network today. Try again tomorrow. Nothing was charged.'],
  attempt_limit: [429, 'FREE_TRIAL_ATTEMPT_LIMIT', 'The free Final Report could not be completed after several attempts. Contact support. Nothing was charged.'],
  paused: [503, 'FREE_TRIAL_PAUSED', 'Free reports are paused for today. Try again tomorrow. Nothing was charged.'],
  unavailable: [503, 'ALLOWANCE_UNAVAILABLE', 'Your free report could not be checked. Nothing was charged. Try again shortly.'],
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REQUEST_ID = /^[A-Za-z0-9_-]{8,128}$/;
/** Matches the credit reservation TTL: a claim older than this is treated as abandoned. */
export const STALE_CLAIM_MS = 15 * 60_000;
/** Lifetime of a credit reservation in the ledger (paid_reserve_credit p_ttl). Generation must finish well inside it. */
export const RESERVATION_TTL_MS = 15 * 60_000;
export const GENERATION_TIMEOUT_MS = 90_000;
const MAX_SOURCE_CHARS = 400_000;
const MAX_DOCUMENTS = 60;

/*
 * Cost controls for model calls. Every failed generation releases the customer's credit, so these limits bound
 * what Navigator itself spends on failing calls. Two failure classes are kept apart:
 *  - model-output: the model answered but the answer failed Navigator's checks. Repeating the same source set
 *    tends to repeat the failure, so it counts per source set (PACKET_ATTEMPT_LIMIT) and per account (cooldown).
 *  - upstream: the model call itself failed or timed out. This is an outage, not a customer problem. It never
 *    counts against the customer, and only the system-wide breaker limits it.
 */
export type FailureClass = 'model-output' | 'upstream';
export const PACKET_ATTEMPT_LIMIT = 3;
export const ACCOUNT_FAILURE_LIMIT = 3;
/** Hard daily ceiling on model-output failures per account. A rolling cooldown alone would allow one more every 30 min. */
export const ACCOUNT_DAILY_FAILURE_CAP = 6;
export const ACCOUNT_FAILURE_WINDOW_MS = 24 * 60 * 60_000;
export const ACCOUNT_COOLDOWN_MS = 30 * 60_000;
export const BREAKER_FAILURE_LIMIT = 5;
export const BREAKER_WINDOW_MS = 10 * 60_000;

/** A refusal that tells the caller when to try again. */
class PauseError extends CaseError {
  constructor(status: number, code: string, message: string, readonly retryAfter: number) {
    super(status, code, message);
  }
}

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
  report: StoredReport | BrowserReportPointer | null;
  updated_at: string;
  attempts?: number | null;
  failure_class?: FailureClass | null;
}

const reply = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers } });

function fail(error: unknown) {
  if (error instanceof PauseError) {
    return reply({ code: error.code, error: error.message, retryable: true, retryAfterSeconds: error.retryAfter },
      error.status, { 'Retry-After': String(error.retryAfter) });
  }
  if (error instanceof CaseError) {
    return reply({ code: error.code, error: error.message, retryable: error.status >= 500 }, error.status);
  }
  return reply({ code: 'ASSESSMENT_UNAVAILABLE', error: 'The assessment could not be completed. Retry safely.', retryable: true }, 503);
}

/** Model-call failures in the window, newest first. Only rows that reached the model are counted. */
async function recentModelFailures(
  rest: Rest, accountId: string | null, windowMs: number, classes: FailureClass[],
): Promise<string[]> {
  const since = new Date(Date.now() - windowMs).toISOString();
  const scope = accountId ? `&account_id=eq.${accountId}` : '';
  const rows = await rest('GET',
    `navigator_case_assessments?select=updated_at&status=eq.failed&failure_class=in.(${classes.join(',')})&updated_at=gte.${since}${scope}`);
  if (!Array.isArray(rows)) throw new CaseError(503, 'CASE_DATABASE_UNAVAILABLE');
  return rows.map((r: { updated_at: string }) => r.updated_at);
}

/** System-wide breaker: too many failed model calls lately means the upstream model is unwell. Nothing is called. */
async function breakerOpen(rest: Rest): Promise<boolean> {
  const failures = await recentModelFailures(rest, null, BREAKER_WINDOW_MS, ['model-output', 'upstream']);
  return failures.length >= BREAKER_FAILURE_LIMIT;
}

/**
 * Per-account cooldown for repeated model-output failures on this account's cases. Upstream failures never count
 * against the customer. Returns the seconds to wait, or 0.
 */
async function accountCooldownSeconds(rest: Rest, accountId: string): Promise<number> {
  const failures = (await recentModelFailures(rest, accountId, ACCOUNT_FAILURE_WINDOW_MS, ['model-output']))
    .map(Date.parse).filter(Number.isFinite).sort((a, b) => b - a);
  if (failures.length < ACCOUNT_FAILURE_LIMIT) return 0;
  // Paused until the newest failure is COOLDOWN old, and, once the daily cap is reached, until enough failures have
  // aged out of the window that fewer than the cap remain.
  const untilCooldown = failures[0] + ACCOUNT_COOLDOWN_MS;
  const untilCapClears = failures.length >= ACCOUNT_DAILY_FAILURE_CAP
    ? failures[ACCOUNT_DAILY_FAILURE_CAP - 1] + ACCOUNT_FAILURE_WINDOW_MS
    : 0;
  const remaining = Math.max(untilCooldown, untilCapClears) - Date.now();
  return remaining > 0 ? Math.ceil(remaining / 1000) : 0;
}

/** SHA-256 of the exact source set, so a changed document, page, paragraph or name is a new assessment. */
export async function packetDigest(packet: SourcePacket, browser = false): Promise<string> {
  const refs = packet.sources.map(s => [s.documentId, s.document, s.page, s.paragraph, s.text]);
  const payload = JSON.stringify(browser ? ['binder-v1', refs] : refs);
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
 * owner, and the processing cost is recorded here, once per report (unique on assessment_id).
 *
 * Only reservation-missing pauses new work, and only after SETTLEMENT_EXCEPTION_LIMIT in the window. The other
 * reasons (settlement-unavailable, reservation-released) come from Navigator's own ledger or from processing
 * running past the reservation lifetime; they are recorded for review but never penalise the customer.
 * Saved reports stay readable in every case.
 */
export const SETTLEMENT_EXCEPTION_LIMIT = 2;
export const SETTLEMENT_EXCEPTION_WINDOW_MS = 30 * 24 * 60 * 60_000;
const PAUSING_EXCEPTION = 'reservation-missing';

async function recordException(rest: Rest, accountId: string, matterId: string, assessmentId: string, reason: string) {
  await rest('POST', 'navigator_settlement_exceptions?on_conflict=assessment_id&select=id',
    { account_id: accountId, matter_id: matterId, assessment_id: assessmentId, reason, recorded_at: new Date().toISOString() },
    'resolution=ignore-duplicates,return=representation');
}

async function recentExceptionCount(rest: Rest, accountId: string): Promise<number> {
  const since = new Date(Date.now() - SETTLEMENT_EXCEPTION_WINDOW_MS).toISOString();
  const rows = await rest('GET',
    `navigator_settlement_exceptions?select=id&account_id=eq.${accountId}&reason=eq.${PAUSING_EXCEPTION}&recorded_at=gte.${since}&limit=${SETTLEMENT_EXCEPTION_LIMIT}`);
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
  row: { id: string; session_id?: string | null; request_id?: string | null; reservation_id?: string | null }, rpc: CreditRpc,
): Promise<'completed' | 'pending'> {
  const settled = await settleCredit(row, rpc);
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
        request_id: claim.requestId, session_id: claim.sessionId, source_count: claim.sourceCount, attempts: 1,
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
    {
      status: 'running', request_id: claim.requestId, session_id: claim.sessionId, reservation_id: null, report: null,
      source_count: claim.sourceCount, attempts: (latest.attempts ?? 0) + 1, failure_class: null, failure_code: null,
      updated_at: now.toISOString(),
    },
    'return=representation');
  if (!Array.isArray(won) || won.length !== 1) throw inProgress();
  return latest.id;
}

function views(report: StoredReport, snippetsOnly = false) {
  return {
    createdAt: report.createdAt,
    parent: buildParentView(report.sections, report.packet),
    professional: buildProfessionalView(report.sections, report.packet, snippetsOnly ? 450 : undefined),
    sourceCount: report.packet.sources.length,
    documentsWithoutText: report.documentsWithoutText,
    unpaginated: report.packet.unpaginated,
  };
}

async function savedView(
  report: StoredReport | BrowserReportPointer, request: Request, env: AssessmentEnv,
  fetcher: typeof fetch, accountId: string, matterId: string,
) {
  return 'kind' in report
    ? loadBrowserReport(env, fetcher, accountId, matterId, recoveryKey(request), report)
    : views(report);
}

function stripFence(text: string): string {
  // Trim first, then strip the fences by position. Avoids a backtracking-prone pattern on long whitespace runs.
  const trimmed = text.trim();
  const opened = trimmed.replace(/^```(?:json)?/i, '');
  return (opened.endsWith('```') ? opened.slice(0, -3) : opened).trim();
}

export async function handleRequestCaseAssessment(
  request: Request, env: AssessmentEnv, matterId: string, deps: CaseAssessmentDeps = {},
): Promise<Response> {
  const fetcher = deps.fetcher || fetch;
  let rest: Rest | null = null;
  let accountId = '';
  let claim: { rowId: string; requestId: string; sessionId: string; priorAttempts: number } | null = null;
  let reservationId: string | null = null;
  let rpc: CreditRpc | null = null;
  let generated = false;
  let modelCalled = false;
  let failureClass: FailureClass | null = null;
  try {
    if (env.ANALYZER_ENABLED !== 'true') throw new CaseError(503, 'ANALYZER_DISABLED', 'Assessments are not available right now.');
    if (!UUID.test(matterId)) throw new CaseError(404, 'CASE_NOT_FOUND', 'Case not found.');
    const auth = await (deps.authenticate || verifyFirebaseRequest)(request, env);
    if (auth.status !== 'verified') {
      throw new CaseError(auth.status === 'denied' ? 401 : 503, 'SIGN_IN_REQUIRED', 'Sign in to request an assessment.');
    }
    // A Pro session pays from its allowance. Anyone else may only use the free demonstration's single-document Final Report.
    const paidSessionId = extractSessionId(request.headers.get('X-PS-Session'));
    const paid = paidSessionId ? await (deps.readPaidSession || readVerifiedPaidSession)(env, auth.uid, paidSessionId, fetcher) : null;
    if (paid?.status === 'unavailable') {
      throw new CaseError(503, 'ENTITLEMENT_UNAVAILABLE', 'Your plan could not be checked. Nothing was charged. Try again shortly.');
    }
    const pro = paid?.status === 'verified' && paid.session.tier === 'Pro' ? paid.session : null;
    const sessionId = pro ? paidSessionId! : FREE_DEMO_SESSION;

    const body = await boundedAssessmentBody(request);
    if (!body || typeof body.requestId !== 'string' || !REQUEST_ID.test(body.requestId)) {
      throw new CaseError(400, 'INVALID_REQUEST', 'A request identifier is required.');
    }
    const requestId = body.requestId;

    rest = createRest(env, fetcher);
    const account = await resolveActiveAccount(rest, auth.uid, auth.email ?? null);
    accountId = account.id;
    await requireOwnedMatter(rest, accountId, matterId);

    const browser = 'browserDocuments' in body;
    const secret = browser ? recoveryKey(request) : null;
    if (browser && (env.CASE_ASSESSMENT_BROWSER_ENABLED !== 'true' ||
        env.CASE_ASSESSMENT_BROWSER_RETENTION_CONFIRMED !== 'true')) {
      throw new CaseError(503, 'BROWSER_ASSESSMENT_DISABLED', 'Assessments using Binder files are not available right now. Nothing was charged.');
    }
    if (browser && (body.shareBrowserText !== true || !secret)) {
      throw new CaseError(400, 'BROWSER_ASSESSMENT_CONSENT_REQUIRED', 'Confirm which Binder files to share. Nothing was charged.');
    }
    const { docs, withoutText } = browser
      ? { docs: browserSources(body.browserDocuments), withoutText: [] }
      : await loadSources(rest, deps.store || supabaseObjectStore(env, fetcher), accountId, matterId);
    const packet = buildSourcePacket(docs);
    const sourceDocumentIds = new Set(packet.sources.map(source => source.documentId));
    if (!packet.sources.length || (browser && sourceDocumentIds.size !== docs.length)) {
      throw new CaseError(422, 'NO_SOURCE_TEXT', 'One or more selected files have no readable text. Check the Binder before trying again.');
    }
    const digest = await packetDigest(packet, browser);
    const latest = await readRow(rest, accountId, matterId, digest);

    // Finished for this exact source set: return it. No new charge.
    if (latest?.status === 'completed' && latest.report) {
      return reply({ reused: true, ...await savedView(latest.report, request, env, fetcher, accountId, matterId) });
    }
    // Saved but not yet settled: settle it. Never regenerate.
    if (latest?.status === 'generated' && latest.report) {
      const view = await savedView(latest.report, request, env, fetcher, accountId, matterId);
      rpc = deps.rpc || createStagingCreditRpc(env, fetcher);
      const state = await settleGenerated(rest, accountId, matterId, latest, rpc);
      return reply({ reused: true, pendingSettlement: state === 'pending', ...view });
    }
    // Another request is working on this now, and its claim has not gone stale.
    if (latest?.status === 'running' && Date.now() - Date.parse(latest.updated_at) < STALE_CLAIM_MS) throw inProgress();

    // A stale claim may still hold a reservation from an attempt that stopped part way. Release it before the
    // new attempt reserves, so no one holds two units. If the release cannot be confirmed, do not reclaim.
    if (latest?.status === 'running' && latest.reservation_id) {
      rpc = deps.rpc || createStagingCreditRpc(env, fetcher);
      const released = await releaseCredit(latest.session_id ?? '', latest.request_id ?? '', latest.reservation_id, rpc);
      if (released.status === 'unavailable') {
        throw new CaseError(503, 'ALLOWANCE_UNAVAILABLE', 'An earlier attempt could not be closed yet. Nothing was charged. Try again shortly.');
      }
    }

    // Accounts with too many unresolved settlement exceptions cannot start new work. Nothing is reserved.
    if ((await recentExceptionCount(rest, accountId)) >= SETTLEMENT_EXCEPTION_LIMIT) {
      throw new CaseError(403, 'SETTLEMENT_REVIEW_REQUIRED',
        'New assessments are paused for this account while a billing check is completed. Saved reports are still available. Nothing was charged.');
    }

    // Bounded retries. A source set that failed its own checks several times is not sent again unchanged.
    if (latest?.status === 'failed' && latest.failure_class === 'model-output' && (latest.attempts ?? 0) >= PACKET_ATTEMPT_LIMIT) {
      throw new CaseError(422, 'ASSESSMENT_RETRY_LIMIT',
        'This case could not be assessed after several attempts. Your documents have not been changed. Contact support if you need help with this case. Nothing was charged.');
    }
    // Operational pause: the upstream model is failing system-wide. Nothing is called and nothing is reserved.
    if (await breakerOpen(rest)) {
      throw new PauseError(503, 'ASSESSMENT_TEMPORARILY_UNAVAILABLE',
        'Assessments are paused while the service recovers. Nothing was charged. Saved reports are still available.', 300);
    }
    // Per-account cooldown after repeated checks failures on this account's cases.
    const cooldown = await accountCooldownSeconds(rest, accountId);
    if (cooldown > 0) {
      throw new PauseError(429, 'ASSESSMENT_COOLDOWN',
        'Several recent assessments could not be checked, so new ones are paused for a short time. Nothing was charged.', cooldown);
    }

    // The free demonstration covers one document. A case-wide assessment of several documents needs a plan.
    if (!pro && (docs.length !== 1 || sourceDocumentIds.size !== 1 || withoutText.length)) {
      throw new CaseError(403, 'ENTITLEMENT_REQUIRED',
        'An assessment of several documents needs a plan. Your free Final Report covers your one demonstration document. Nothing was charged.');
    }

    // 1. Claim the attempt (no credit yet).
    const rowId = await claimAttempt(rest, accountId, matterId, digest, latest, { requestId, sessionId, sourceCount: packet.sources.length });
    claim = { rowId, requestId, sessionId, priorAttempts: latest?.attempts ?? 0 };

    // 2. Reserve the credit for this claim.
    rpc = deps.rpc || createStagingCreditRpc(env, fetcher);
    if (pro) {
      const credit = await reserveVerifiedPaidCredit(pro, 'forensic', requestId, rpc);
      if (credit.status === 'limit') throw new CaseError(402, 'ALLOWANCE_USED', 'You have used this month\'s assessments. Nothing was charged.');
      if (credit.status === 'denied') throw new CaseError(403, 'ENTITLEMENT_REQUIRED', 'An assessment needs an active plan.');
      if (credit.status === 'unavailable') throw new CaseError(503, 'ALLOWANCE_UNAVAILABLE', 'Your allowance could not be checked. Nothing was charged. Try again shortly.');
      if (credit.status !== 'reserved' || !credit.reservation_id) throw inProgress();
      reservationId = credit.reservation_id;
    } else {
      const free = await reserveFreeFinalReport({
        uid: auth.uid, email: auth.email ?? null, emailVerified: auth.emailVerified, ip: request.headers.get('cf-connecting-ip'),
        requestId, documentId: await canonicalDocumentId(docs[0].extractedText), rpc, env, fetcher,
      });
      if (free.status === 'joined') throw inProgress();
      if (free.status !== 'reserved') throw new CaseError(...FREE_REFUSALS[free.status]);
      reservationId = free.reservationId;
    }
    await setRow(rest, accountId, rowId, { reservation_id: reservationId });

    // 3. Generate from the case's own sources only. One call, no automatic retry: retries are the customer's
    // explicit choice and are bounded by the breaker and the per-source-set limit.
    const generate = deps.generate || createCloudflareGenerateFn(env, fetcher);
    const prompt = buildCaseAssessmentRequest(packet);
    let result;
    modelCalled = true;
    try {
      result = await generate({
        system: prompt.system + (browser ? '\nCover every supplied document: cite at least one source from each, including documents that qualify or contradict another. Use no more than eight citations per point.' : ''),
        messages: [{ role: 'user', content: [{ type: 'text', text: prompt.user }] }],
        max_tokens: 8000, timeoutMs: GENERATION_TIMEOUT_MS, retries: 0, allowTruncated: true,
        requestId, stage: 'case_assessment', mode: 'full',
      }, DEFAULT_FORENSIC_MODEL);
    } catch (error) {
      failureClass = 'upstream';
      throw error;
    }
    if (result.stopReason === 'max_tokens') {
      failureClass = 'model-output';
      throw new CaseError(502, 'ASSESSMENT_OUTPUT_LIMIT', 'The assessment was too long to finish. Nothing was charged.');
    }

    // 4. Validate every citation and quotation against the packet before anything is saved.
    let sections: CaseAssessmentSections;
    try {
      sections = validateCaseAssessment(JSON.parse(stripFence(result.text)), packet);
      if (browser) {
        const points = Object.values(sections).flat();
        if (points.some(point => point.sources.length > 8)) throw new AssessmentRejected('too-many-citations');
        const cited = new Set(points.flatMap(point => point.sources));
        const covered = new Set(packet.sources.filter(source => cited.has(source.id)).map(source => source.documentId));
        if (covered.size !== docs.length) throw new AssessmentRejected('missing-document');
      }
    } catch (error) {
      // Anything that goes wrong with the model's answer is a model-output failure, including a validator fault on an
      // odd answer, so it is limited per source set and per account rather than only by the system breaker.
      failureClass = 'model-output';
      if (error instanceof AssessmentRejected || error instanceof SyntaxError) {
        throw new CaseError(502, 'INVALID_ASSESSMENT', 'The assessment failed its source checks. Nothing was charged.');
      }
      throw error;
    }

    // 5. Save, then settle the credit. A saved report is never regenerated if settlement fails.
    const report: StoredReport = { matterId, createdAt: new Date().toISOString(), sections, packet, documentsWithoutText: withoutText };
    const view = views(report, browser);
    const saved = secret ? await saveBrowserReport(env, fetcher, accountId, matterId, secret, view) : report;
    // The ledger stores only expiry/object metadata for Binder files, never their text or report.
    await setRow(rest, accountId, rowId, { status: 'generated', report: saved });
    generated = true;
    const state = await settleGenerated(rest, accountId, matterId, { id: rowId, session_id: sessionId, request_id: requestId, reservation_id: reservationId }, rpc);
    return reply({ reused: false, pendingSettlement: state === 'pending', ...view });
  } catch (error) {
    if (claim && rest && !generated) {
      if (reservationId && rpc) {
        const released = await releaseCredit(claim.sessionId, claim.requestId, reservationId, rpc)
          .catch(() => ({ status: 'unavailable' as const }));
        // If the release cannot be confirmed, the row stays running and keeps its reservation id. The stale-claim path
        // releases it before any new attempt, so the unit is never orphaned and nothing is charged twice.
        if (released.status === 'unavailable') return fail(error);
      }
      // Failures after the model was called are classified for the cost controls. Anything earlier is
      // unclassified: no model cost, so it counts nowhere. In every case the credit was released above.
      const cls: FailureClass | null = modelCalled ? (failureClass ?? 'upstream') : null;
      const code = error instanceof CaseError ? error.code : 'ASSESSMENT_UNAVAILABLE';
      // A refusal before any model call (allowance, free entitlement) is not an attempt at this source set.
      await setRow(rest, accountId, claim.rowId, { status: 'failed', report: null, failure_class: cls, failure_code: code, ...(cls ? {} : { attempts: claim.priorAttempts }) })
        .catch(() => undefined);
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
    const row = rows[0] as Row | undefined;
    if (!row?.report) return reply({ report: null });
    const view = await savedView(row.report, request, env, fetcher, account.id, matterId);
    if (row.status === 'generated') {
      const rpc = deps.rpc || createStagingCreditRpc(env, fetcher);
      const state = await settleGenerated(rest, account.id, matterId, row, rpc);
      return reply({ reused: true, pendingSettlement: state !== 'completed', ...view });
    }
    return reply({ reused: true, ...view });
  } catch (error) {
    return fail(error);
  }
}
