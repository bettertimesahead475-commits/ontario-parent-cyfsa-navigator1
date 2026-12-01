/**
 * Scheduled retention sweep for case documents. Runs from a Worker cron trigger (Pages Functions cannot
 * run schedules). It is server-side only and works across accounts, because it enforces a rule that
 * applies to every account equally; it never reads or returns document content.
 *
 *  1. Documents uploaded before retain_until existed get one, counted from their upload date.
 *  2. Documents past retain_until are removed through removeDocumentRow, the same path a parent's delete
 *     uses: bytes, derived points, sync records, then the record. A failure keeps the record and the next
 *     run retries it.
 * Each run handles a bounded batch, so a backlog is cleared over several runs and a run never times out.
 */
import { createRest, type CaseEnv } from './_parent-cases';
import { removeDocumentRow, retainUntilFor, type ObjectStore } from './_case-documents';

export const SWEEP_BATCH = 100;

export interface SweepResult { backfilled: number; removed: number; failed: number }

export async function runRetentionSweep(
  env: CaseEnv,
  deps: { fetcher: typeof fetch; store: ObjectStore; now?: Date },
): Promise<SweepResult> {
  const now = deps.now ?? new Date();
  const rest = createRest(env, deps.fetcher);
  const result: SweepResult = { backfilled: 0, removed: 0, failed: 0 };

  const unset = await rest('GET', `navigator_case_documents?select=id,created_at&retain_until=is.null&deleted_at=is.null&limit=${SWEEP_BATCH}`);
  for (const row of Array.isArray(unset) ? unset : []) {
    const created = new Date(row.created_at);
    await rest('PATCH', `navigator_case_documents?id=eq.${encodeURIComponent(row.id)}&select=id`,
      { retain_until: retainUntilFor(Number.isNaN(created.getTime()) ? now : created) }, 'return=representation');
    result.backfilled += 1;
  }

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
