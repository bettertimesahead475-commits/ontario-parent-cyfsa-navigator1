/**
 * HTTP handler for targeted reanalysis, with every external dependency injected so it can be tested with mocks.
 *
 * Gates, in order (a failure stops before any credit is touched):
 *   1. DOCUMENT_REANALYSIS_ENABLED must be "true", else 404. The route stays hidden until staging is verified.
 *   2. ANALYZER_ENABLED must be "true", else 503.
 *   3. A verified Firebase identity (no uid from the body).
 *   4. JSON body: confirmed === true, a documentId, a requestId and an optional audience.
 *   5. The response audience is resolved before any credit is touched. Professional needs a verified matter reviewer.
 *   6. runTargetedReanalysis: ownership, paid-credit transaction, then the analyzer output is parsed and saved as a
 *      new version through the append-only store. The credit is finalized only after the save.
 */
import { resolveResponseAudience, type ResponseAudience } from '../../shared/legal-intelligence/response-audience';
import { stripJsonCodeFence } from '../../shared/linearText';
import type { ReanalysisDocument } from '../../shared/legal-intelligence/case-analysis';
import { runTargetedReanalysis, type TargetedReanalysisOutcome } from './_targeted-reanalysis';
import { saveDocumentAnalysisVersion, type VersionRest } from './_document-analysis-versions';
import type { CreditRpc } from './_paid-credit-reservation';
import type { SupabaseStagingConfig } from './_supabase-paid-session';

export interface ReanalysisModelInput { system: string; user: string }
export type ReanalysisModel = (input: ReanalysisModelInput) => Promise<string>;

export interface ReanalysisRouteDeps {
  env: SupabaseStagingConfig & { DOCUMENT_REANALYSIS_ENABLED?: string; ANALYZER_ENABLED?: string };
  /** Returns the verified Firebase uid, or null when the token is missing or invalid. */
  verifyUid: (request: Request) => Promise<string | null>;
  /** Returns the caller's account id, or null when the caller has no active account. */
  accountIdFor: (uid: string) => Promise<string | null>;
  /** Loads the document with its owner and text flags. Returns null when it does not exist. */
  loadDocument: (documentId: string) => Promise<(ReanalysisDocument & { text: string }) | null>;
  /** True only for a verified REVIEWER of the document's matter. */
  isMatterReviewer: (uid: string, documentId: string) => Promise<boolean>;
  rpc: CreditRpc;
  rest: VersionRest;
  model: ReanalysisModel;
  /** Builds the analyzer prompt for a document's text. Returns the system and user messages. */
  buildPrompt: (documentText: string) => ReanalysisModelInput;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REQUEST_ID = /^[A-Za-z0-9_-]{8,128}$/;
const MAX_BODY_BYTES = 4096;

const json = (body: unknown, status: number) =>
  Response.json(body, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });

function parseReport(text: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(stripJsonCodeFence(text));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('REPORT_NOT_OBJECT');
  return parsed as Record<string, unknown>;
}

export async function handleTargetedReanalysis(request: Request, deps: ReanalysisRouteDeps): Promise<Response> {
  if (deps.env.DOCUMENT_REANALYSIS_ENABLED !== 'true') return json({ error: 'NOT_FOUND' }, 404);
  if (deps.env.ANALYZER_ENABLED !== 'true') return json({ error: 'ANALYZER_DISABLED' }, 503);
  if (request.method !== 'POST') return json({ error: 'METHOD_NOT_ALLOWED' }, 405);

  const uid = await deps.verifyUid(request);
  if (!uid) return json({ error: 'SIGN_IN_REQUIRED' }, 401);

  const raw = await request.text();
  if (new TextEncoder().encode(raw).byteLength > MAX_BODY_BYTES) return json({ error: 'INPUT_TOO_LARGE' }, 413);
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(raw);
  } catch {
    return json({ error: 'INVALID_REQUEST' }, 400);
  }
  if (!body || typeof body !== 'object') return json({ error: 'INVALID_REQUEST' }, 400);
  if (body.confirmed !== true) return json({ error: 'CONFIRMATION_REQUIRED' }, 400);
  if (typeof body.documentId !== 'string' || !UUID.test(body.documentId)) return json({ error: 'INVALID_REQUEST' }, 400);
  if (typeof body.requestId !== 'string' || !REQUEST_ID.test(body.requestId)) return json({ error: 'INVALID_REQUEST' }, 400);
  const sessionId = request.headers.get('X-PS-Session') ?? '';
  if (!UUID.test(sessionId)) return json({ error: 'INDIVIDUAL_CASE_ACCESS_REQUIRED' }, 403);

  const documentId = body.documentId;
  const doc = await deps.loadDocument(documentId);
  const accountId = await deps.accountIdFor(uid);
  if (!accountId) return json({ error: 'ACCOUNT_UNAVAILABLE' }, 403);

  // Resolve the audience before any credit is touched. Professional mode needs a verified reviewer of this matter.
  const reviewer = body.audience === 'professional' ? await deps.isMatterReviewer(uid, documentId) : false;
  const audience = resolveResponseAudience(body.audience, reviewer);
  if (audience.ok === false) return json({ error: audience.reason }, audience.reason === 'UNKNOWN_AUDIENCE' ? 400 : 403);

  const outcome: TargetedReanalysisOutcome = await runTargetedReanalysis({
    env: deps.env,
    verifiedFirebaseUid: uid,
    sessionId,
    requestId: body.requestId,
    confirmed: true,
    document: doc ? { id: documentId, deleted: false, hasText: doc.hasText, ownerAccountId: doc.ownerAccountId } : null,
    callerAccountId: accountId,
    rpc: deps.rpc,
    analyzeAndSave: async (docId, requestId) => {
      const { system, user } = deps.buildPrompt(doc?.text ?? '');
      let report: Record<string, unknown>;
      try {
        report = parseReport(await deps.model({ system, user }));
      } catch {
        throw new Error('ANALYSIS_OUTPUT_INVALID');
      }
      const saved = await saveDocumentAnalysisVersion(deps.rest, { accountId, documentId: docId, requestId, report });
      return { versionId: saved.versionId };
    },
  });

  return outcomeResponse(outcome, audience.audience);
}

function outcomeResponse(outcome: TargetedReanalysisOutcome, audience: ResponseAudience): Response {
  switch (outcome.status) {
    case 'delivered':
      return json({ status: 'delivered', versionId: outcome.versionId, audience }, 200);
    case 'confirmation_required':
      return json({ error: 'CONFIRMATION_REQUIRED' }, 400);
    case 'refused':
      if (outcome.reason === 'NOT_FOUND' || outcome.reason === 'NOT_OWNER') return json({ error: 'DOCUMENT_NOT_FOUND' }, 404);
      return json({ error: outcome.reason }, 409);
    case 'in_progress':
      return json({ error: 'REANALYSIS_IN_PROGRESS' }, 409);
    case 'limit':
      return json({ error: 'CREDIT_LIMIT_REACHED' }, 402);
    case 'denied':
      return json({ error: 'INDIVIDUAL_CASE_ACCESS_REQUIRED' }, 403);
    case 'failed':
      return json({ error: 'ANALYSIS_FAILED' }, 502);
    default:
      return json({ error: 'ENTITLEMENT_UNAVAILABLE' }, 503);
  }
}
