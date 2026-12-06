/**
 * Entitlement reservation for isolated staging job creation (issue #248).
 *
 * Reuses the production credit contracts unchanged: verified paid session (readVerifiedPaidSession), platform paid cap
 * (takeCapUnit), and paid_reserve_credit / paid_release_credit through createStagingCreditRpc. Every call uses the
 * isolated scoped env and the guarded fetch, so no other origin can be reached.
 *
 * Paid sessions only. Free trials need a Turnstile secret, which the isolated environment does not carry, so they
 * refuse explicitly (FREE_TRIAL_NOT_ENABLED) rather than skipping the CAPTCHA gate.
 *
 * Duplicate claims (joined / in_progress / consumed) belong to another claimant and are never released by this caller.
 */
import { originOf, isAcceptableIsolatedOrigin } from '../../shared/isolatedStagingAnalyzer';
import { reserveVerifiedPaidCredit, type CreditRpc } from './_paid-credit-reservation';
import { releasePaidReservation } from './_paid-credit-lifecycle';
import { readVerifiedPaidSession } from './_supabase-paid-session';
import { createStagingCreditRpc, type StagingRpcEnv } from './_staging-credit-rpc';
import { platformDailyKey, spendLimit, takeCapUnit, type FreeTrialEnv } from './_free-trial';
import { resolveSupabaseTarget, type SupabaseTargetEnv } from './_supabase-target';

/** The scoped env produced by isolatedDatabaseEnv(): nothing else from the Pages environment is passed on. */
export interface IsolatedEntitlementEnv {
  APP_ENVIRONMENT: 'staging';
  STAGING_SUPABASE_URL: string;
  STAGING_SUPABASE_SERVICE_ROLE_KEY: string;
  origin: string;
}

export type IsolatedEntitlementRefusal = {
  status: 'refused';
  code: string;
  httpStatus: 403 | 409 | 503;
  retryable: boolean;
};

export type IsolatedEntitlement =
  | { status: 'reserved'; uid: string; jobId: string; sessionId: string; reservationId: string; tier: string }
  | IsolatedEntitlementRefusal;

export interface ReserveIsolatedEntitlementInput {
  uid: string;
  jobId: string;
  sessionId: string | null;
  analysisType: 'quick' | 'forensic';
  env: IsolatedEntitlementEnv;
  fetcher: typeof fetch;
  now?: Date;
  /** Test seam: a CreditRpc built from another transport. Production code never passes this. */
  rpc?: CreditRpc;
}

/** Fail closed: the scoped env must be the isolated staging database and nothing else. */
export function assertIsolatedEntitlementScope(env: IsolatedEntitlementEnv | undefined): void {
  if (!env) throw new Error('Isolated entitlement scope refused');
  // Read through the sanctioned resolver only, so the resolved URL is what gets compared with the isolated origin.
  const target = resolveSupabaseTarget(env as unknown as SupabaseTargetEnv);
  if (env.APP_ENVIRONMENT !== 'staging' || !isAcceptableIsolatedOrigin(env.origin) ||
      originOf(target.url) !== env.origin || !target.serviceRoleKey ||
      Object.keys(env).some((k) => k.startsWith('PRODUCTION_'))) {
    throw new Error('Isolated entitlement scope refused');
  }
}

const refuse = (code: string, httpStatus: IsolatedEntitlementRefusal['httpStatus'], retryable: boolean): IsolatedEntitlementRefusal =>
  ({ status: 'refused', code, httpStatus, retryable });

export async function reserveIsolatedEntitlement(input: ReserveIsolatedEntitlementInput): Promise<IsolatedEntitlement> {
  assertIsolatedEntitlementScope(input.env);
  if (!input.sessionId) return refuse('FREE_TRIAL_NOT_ENABLED', 403, false);

  const now = input.now ?? new Date();
  const env = input.env as unknown as FreeTrialEnv & StagingRpcEnv;
  const rpc: CreditRpc = input.rpc ?? createStagingCreditRpc(env, input.fetcher);

  const session = await readVerifiedPaidSession(env, input.uid, input.sessionId, input.fetcher);
  if (session.status === 'denied') return refuse('SESSION_INVALID', 403, false);
  if (session.status !== 'verified') return refuse('SESSION_UNAVAILABLE', 503, true);

  // Platform paid cap, taken before any provider call, as analyze.ts does. The request id is the job id, so a
  // retry of the same job does not spend a second unit.
  const cap = await takeCapUnit(platformDailyKey('paid', now), input.jobId, spendLimit(env, 'PAID_PLATFORM_DAILY_LIMIT'), rpc);
  if (cap === 'limit') return refuse('PLATFORM_DAILY_LIMIT', 503, false);
  if (cap !== 'ok') return refuse('ENTITLEMENT_UNAVAILABLE', 503, true);

  const reservation = await reserveVerifiedPaidCredit(session.session, input.analysisType, input.jobId, rpc, now);
  switch (reservation.status) {
    case 'reserved':
      return {
        status: 'reserved',
        uid: input.uid,
        jobId: input.jobId,
        sessionId: session.session.sessionId,
        reservationId: reservation.reservation_id as string,
        tier: session.session.tier,
      };
    case 'joined':
    case 'in_progress':
    case 'consumed':
      return refuse('DUPLICATE_CLAIM', 409, false);
    case 'limit':
      return refuse('CREDIT_LIMIT_REACHED', 403, false);
    case 'denied':
      return refuse('ENTITLEMENT_DENIED', 403, false);
    default:
      return refuse('ENTITLEMENT_UNAVAILABLE', 503, true);
  }
}

/** Releases a reservation this caller owns. A settled reservation answers 'missing', which is final, not a failure. */
export async function releaseIsolatedEntitlement(
  entitlement: Extract<IsolatedEntitlement, { status: 'reserved' }>,
  env: IsolatedEntitlementEnv,
  fetcher: typeof fetch,
): Promise<'released' | 'missing' | 'unavailable'> {
  assertIsolatedEntitlementScope(env);
  const rpc = createStagingCreditRpc(env as unknown as StagingRpcEnv, fetcher);
  const result = await releasePaidReservation(entitlement.sessionId, entitlement.jobId, entitlement.reservationId, rpc);
  return result.status === 'consumed' ? 'missing' : result.status;
}
