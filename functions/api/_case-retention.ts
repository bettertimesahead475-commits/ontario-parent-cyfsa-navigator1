/**
 * Retention sweep for case documents. Destructive enforcement is OFF: the sweep does nothing unless a caller
 * passes `enforce: true`, and no caller does so. The owner has not approved a retention period. Until the final
 * policy is approved (see engineering/RETENTION_POLICY.md), documents keep retain_until NULL and are never removed
 * automatically. Child-protection proceedings can run for years, so any future period must be preceded by
 * advance warnings and an export opportunity.
 *
 * When enforcement is later approved, expired documents (retain_until in the past) are removed through
 * removeDocumentRow, the same path a parent's delete uses: bytes, derived points, sync records, then the
 * record. A failure keeps the record and the next run retries it. Each run handles a bounded batch.
 *
 * The sweep never reads or returns document content.
 */
import { createRest, type CaseEnv } from './_parent-cases';
import { removeDocumentRow, type ObjectStore } from './_case-documents';

export const SWEEP_BATCH = 100;

export interface SweepResult { enforced: boolean; removed: number; failed: number }

export async function runRetentionSweep(
  env: CaseEnv,
  deps: { fetcher: typeof fetch; store: ObjectStore; now?: Date; enforce?: boolean },
): Promise<SweepResult> {
  if (deps.enforce !== true) return { enforced: false, removed: 0, failed: 0 };
  const now = deps.now ?? new Date();
  const rest = createRest(env, deps.fetcher);
  const result: SweepResult = { enforced: true, removed: 0, failed: 0 };

  const expired = await rest('GET',
    `navigator_case_documents?select=*&deleted_at=is.null&retain_until=lt.${encodeURIComponent(now.toISOString())}&order=retain_until.asc&limit=${SWEEP_BATCH}`);
  for (const row of Array.isArray(expired) ? expired : []) {
    try {
      await removeDocumentRow(rest, deps.store, row);
      result.removed += 1;
    } catch {
      result.failed += 1;
    }
  }
  return result;
}
