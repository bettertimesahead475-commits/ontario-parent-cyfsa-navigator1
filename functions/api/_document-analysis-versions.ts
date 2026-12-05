/**
 * Append-only version history for targeted reanalysis. Writes to navigator_document_analysis_versions
 * (supabase/migrations_pending_approval/create_navigator_document_analysis_versions.sql, not yet applied).
 *
 * - A request that already saved a version returns that version and writes nothing (idempotent per request_id).
 * - A new request gets the next version_no for its document. Earlier rows are never updated or deleted.
 * - A concurrent writer that takes the same version_no fails the unique constraint. The error is thrown, so the paid
 *   transaction releases the credit rather than delivering an unsaved result.
 */

export type VersionRest = (method: 'GET' | 'POST', path: string, body?: unknown, prefer?: string) => Promise<unknown>;

export interface SaveVersionInput {
  accountId: string;
  documentId: string;
  requestId: string;
  report: unknown;
}

export interface SavedVersion {
  versionId: string;
  versionNo: number;
  created: boolean;
}

const TABLE = 'navigator_document_analysis_versions';

function rowsOf(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) throw new Error('VERSION_STORE_UNAVAILABLE');
  return value as Array<Record<string, unknown>>;
}

export async function saveDocumentAnalysisVersion(rest: VersionRest, input: SaveVersionInput): Promise<SavedVersion> {
  const existing = rowsOf(await rest('GET',
    `${TABLE}?select=id,version_no&request_id=eq.${encodeURIComponent(input.requestId)}&account_id=eq.${input.accountId}&limit=1`));
  if (existing.length === 1) {
    return { versionId: String(existing[0].id), versionNo: Number(existing[0].version_no), created: false };
  }

  const latest = rowsOf(await rest('GET',
    `${TABLE}?select=version_no&document_id=eq.${input.documentId}&account_id=eq.${input.accountId}&order=version_no.desc&limit=1`));
  const versionNo = latest.length === 1 ? Number(latest[0].version_no) + 1 : 1;

  const inserted = rowsOf(await rest('POST', `${TABLE}?select=id,version_no`, [{
    account_id: input.accountId,
    document_id: input.documentId,
    version_no: versionNo,
    request_id: input.requestId,
    report: input.report,
  }], 'return=representation'));
  if (inserted.length !== 1 || typeof inserted[0].id !== 'string') throw new Error('VERSION_NOT_SAVED');
  return { versionId: inserted[0].id as string, versionNo, created: true };
}
