/**
 * Entitlement reservation for isolated staging job creation (issue #248).
 *
 * NOT BUILT. The default refuses every request, so no isolated job can be created and no credit can be reserved.
 * The real implementation must reserve through the isolated database only (scoped env, guarded fetch) and must be
 * idempotent per job ID. It must not read production settings or bypass the credit rules in functions/api/analyze.ts.
 */
export type IsolatedEntitlement =
  | { status: 'reserved'; reservationId: string; sessionId: string | null }
  | { status: 'refused'; code: string };

export async function reserveIsolatedEntitlement(
  _uid: string,
  _jobId: string,
  _env: Record<string, unknown>,
  _fetcher: typeof fetch,
): Promise<IsolatedEntitlement> {
  return { status: 'refused', code: 'ISOLATED_ENTITLEMENT_NOT_BUILT' };
}
