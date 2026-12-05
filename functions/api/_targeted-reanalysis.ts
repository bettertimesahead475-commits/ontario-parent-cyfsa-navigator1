/**
 * Targeted reanalysis of one document, behind explicit customer confirmation and the existing paid-credit path.
 *
 * Order of checks (each step stops the flow before any credit is touched):
 *   1. The customer must confirm. No confirmation means no reservation and no analyzer call.
 *   2. The document must be the caller's own, live and text-bearing (planTargetedReanalysis).
 *   3. The paid-credit transaction (runVerifiedPaidAnalysis) reserves a credit, runs the work, and finalizes
 *      only after the work returns. If the work throws, the reservation is released.
 *
 * The work callback must save the new analysis version before it returns. That keeps the ordering safe: a credit is
 * consumed only after the result is stored, and a failed save releases the credit. The caller supplies the
 * callback, so the analyzer and storage stay outside this module. Earlier versions are never overwritten.
 */
import { planTargetedReanalysis, type ReanalysisDocument } from '../../shared/legal-intelligence/case-analysis';
import { runVerifiedPaidAnalysis } from './_paid-analysis-transaction';
import type { CreditRpc } from './_paid-credit-reservation';
import type { SupabaseStagingConfig } from './_supabase-paid-session';

export interface ReanalysisSavedVersion {
  versionId: string;
}

export interface TargetedReanalysisInput {
  env: SupabaseStagingConfig;
  verifiedFirebaseUid: string;
  sessionId: string;
  /** Idempotency key for the paid request. The same key never reserves a second credit. */
  requestId: string;
  /** Whether the customer confirmed the cost notice in this request. */
  confirmed: boolean;
  document: ReanalysisDocument | null;
  callerAccountId: string;
  rpc: CreditRpc;
  /** Runs the analyzer on the document and saves the result as a new version, keyed by requestId. Throws on failure. */
  analyzeAndSave: (documentId: string, requestId: string) => Promise<ReanalysisSavedVersion>;
}

export type TargetedReanalysisOutcome =
  | { status: 'delivered'; versionId: string }
  | { status: 'confirmation_required' }
  | { status: 'refused'; reason: 'NOT_FOUND' | 'DELETED' | 'NO_TEXT' | 'NOT_OWNER' }
  | { status: 'in_progress' }
  | { status: 'limit' }
  | { status: 'denied' }
  | { status: 'unavailable' }
  | { status: 'failed' };

export async function runTargetedReanalysis(input: TargetedReanalysisInput): Promise<TargetedReanalysisOutcome> {
  if (!input.confirmed) return { status: 'confirmation_required' };

  const plan = planTargetedReanalysis(input.document, input.callerAccountId);
  if (plan.ok === false) return { status: 'refused', reason: plan.reason };

  const outcome = await runVerifiedPaidAnalysis(
    input.env,
    input.verifiedFirebaseUid,
    input.sessionId,
    input.requestId,
    'forensic',
    input.rpc,
    () => input.analyzeAndSave(plan.documentId, input.requestId),
  );

  if (outcome.status === 'delivered') return { status: 'delivered', versionId: outcome.result.versionId };
  if (outcome.status === 'in_progress') return { status: 'in_progress' };
  if (outcome.status === 'limit') return { status: 'limit' };
  if (outcome.status === 'denied') return { status: 'denied' };
  if (outcome.status === 'failed') return { status: 'failed' };
  return { status: 'unavailable' };
}
