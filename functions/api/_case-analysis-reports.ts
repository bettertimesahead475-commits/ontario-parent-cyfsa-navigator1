/**
 * Full analysis reports for a case document, kept on the server so a parent can recover them on another device.
 *
 * Controls:
 *  - the account comes from the verified sign-in and the matter is checked by OWNER membership before any read or
 *    write (requireOwnedMatter). A foreign matter is refused with the same 404 as a missing one;
 *  - the storage prefix is built from the verified account, the matter and the document id only. No request body
 *    field can change where a report is written or read;
 *  - reports live in the PRIVATE case_documents bucket, never at a public or guessable URL;
 *  - a save is create-once: the same analysis for the same document is stored once and a repeat returns
 *    alreadySaved. It never overwrites a stored report;
 *  - saving or reading a report never calls a credit or entitlement function, so it cannot spend or refund
 *    analysis credit. Repeat saves do not add cost;
 *  - the body is size-limited, and the storage paths never reach the browser.
 * The matter check uses the case tables from supabase/migrations_pending_approval/create_navigator_case_items.sql,
 * which are not yet applied to the live database.
 */
import { CaseError, resolveActiveAccount, run, type CaseEnv, type Rest } from './_parent-cases';
import { CASE_DOCUMENT_BUCKET, documentReportPrefix } from './_case-documents';
import { requireOwnedMatter } from './_case-items';
import { resolveSupabaseTarget } from './_supabase-target';

export const MAX_REPORT_BYTES = 2 * 1024 * 1024;
export const MAX_LISTED_REPORTS = 50;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DOCUMENT_ID = /^doc-[0-9a-f]{8}$/;
const ANALYSIS_ID = /^(basic|deep)-[0-9a-f]{8}$/;

/** Storage used for reports. Keys are built by this module only. */
export interface ReportStore {
  /** Creates the object. Returns 'exists' when it is already stored, and never overwrites it. */
  putOnce(key: string, json: string): Promise<'created' | 'exists'>;
  /** Object names under a prefix (names only, relative to the prefix). */
  list(prefix: string, limit: number): Promise<string[]>;
  get(key: string): Promise<unknown | null>;
}

type Deps = Parameters<typeof run>[2] & { reportStore?: ReportStore };

export function supabaseReportStore(env: CaseEnv, fetcher: typeof fetch): ReportStore {
  const target = resolveSupabaseTarget(env);
  const base = target.url;
  const key = (target.serviceRoleKey ?? '').trim();
  if (!base || !key) throw new CaseError(503, 'CASE_DATABASE_UNAVAILABLE');
  const headers = { apikey: key, Authorization: `Bearer ${key}` };
  const objectUrl = (path: string) => new URL(`/storage/v1/object/${CASE_DOCUMENT_BUCKET}/${path}`, base).toString();
  return {
    async putOnce(objectKey, json) {
      const res = await fetcher(objectUrl(objectKey), {
        method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(15000),
        headers: { ...headers, 'Content-Type': 'application/json', 'x-upsert': 'false' }, body: json,
      });
      if (res.status === 409) return 'exists';
      if (!res.ok) throw new CaseError(503, 'CASE_STORAGE_UNAVAILABLE');
      return 'created';
    },
    async list(prefix, limit) {
      const res = await fetcher(new URL(`/storage/v1/object/list/${CASE_DOCUMENT_BUCKET}`, base).toString(), {
        method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(10000),
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ prefix: prefix.replace(/\/$/, ''), limit, sortBy: { column: 'name', order: 'asc' } }),
      });
      if (!res.ok) throw new CaseError(503, 'CASE_STORAGE_UNAVAILABLE');
      const rows = await res.json() as unknown;
      if (!Array.isArray(rows)) throw new CaseError(503, 'CASE_STORAGE_UNAVAILABLE');
      return rows.map(r => String((r as { name?: unknown }).name ?? '')).filter(n => n.endsWith('.json'));
    },
    async get(objectKey) {
      const res = await fetcher(objectUrl(objectKey), { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(15000), headers });
      if (res.status === 404) return null;
      if (!res.ok) throw new CaseError(503, 'CASE_STORAGE_UNAVAILABLE');
      return res.json();
    },
  };
}

function bodyObject(body: unknown): Record<string, any> {
  return body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, any> : {};
}

function reportPrefix(accountId: string, matterId: string, documentId: string): string {
  return documentReportPrefix(accountId, matterId, documentId);
}

function checkedIds(matterId: string, documentId: unknown, analysisId?: unknown) {
  if (!UUID.test(matterId)) throw new CaseError(404, 'MATTER_NOT_FOUND');
  if (typeof documentId !== 'string' || !DOCUMENT_ID.test(documentId)) throw new CaseError(400, 'INVALID_DOCUMENT');
  if (analysisId !== undefined && (typeof analysisId !== 'string' || !ANALYSIS_ID.test(analysisId))) throw new CaseError(400, 'INVALID_ANALYSIS');
  return { documentId: documentId as string, analysisId: analysisId as string | undefined };
}

/** Saves one full report under the verified account. Repeating the same analysis changes nothing. */
export async function saveAnalysisReport(rest: Rest, store: ReportStore, uid: string, email: string | null, matterId: string, body: Record<string, any>) {
  const account = await resolveActiveAccount(rest, uid, email);
  await requireOwnedMatter(rest, account.id, matterId);
  const { documentId, analysisId } = checkedIds(matterId, body.documentId, body.analysisId);
  if (body.mode !== 'basic' && body.mode !== 'deep') throw new CaseError(400, 'INVALID_MODE');
  if (!body.report || typeof body.report !== 'object' || Array.isArray(body.report)) throw new CaseError(400, 'INVALID_REPORT');
  const json = JSON.stringify({ analysisId, mode: body.mode, documentId, report: body.report, savedAt: new Date().toISOString() });
  if (new TextEncoder().encode(json).length > MAX_REPORT_BYTES) throw new CaseError(413, 'REPORT_TOO_LARGE');
  const outcome = await store.putOnce(`${reportPrefix(account.id, matterId, documentId)}${analysisId}.json`, json);
  return { saved: true, alreadySaved: outcome === 'exists' };
}

/** Lists the reports this account saved for one document in this matter, oldest first. */
export async function listAnalysisReports(rest: Rest, store: ReportStore, uid: string, email: string | null, matterId: string, documentId: string) {
  const account = await resolveActiveAccount(rest, uid, email);
  await requireOwnedMatter(rest, account.id, matterId);
  checkedIds(matterId, documentId);
  const prefix = reportPrefix(account.id, matterId, documentId);
  const names = await store.list(prefix, MAX_LISTED_REPORTS);
  const reports: unknown[] = [];
  for (const name of names) {
    const stored = await store.get(prefix + name);
    const record = stored as { analysisId?: unknown; mode?: unknown; documentId?: unknown; report?: unknown; savedAt?: unknown } | null;
    // Only records whose own identity matches the path are returned.
    if (record && record.documentId === documentId && record.analysisId === name.slice(0, -5)) {
      reports.push({ analysisId: record.analysisId, mode: record.mode, savedAt: record.savedAt, report: record.report });
    }
  }
  return { reports };
}

export function handleSaveAnalysisReport(request: Request, env: CaseEnv, matterId: string, deps: Deps = {}): Promise<Response> {
  return withBody(request, env, deps, (rest, uid, email, body) => saveAnalysisReport(rest, reportStoreFor(env, deps), uid, email, matterId, body));
}

export function handleListAnalysisReports(request: Request, env: CaseEnv, matterId: string, deps: Deps = {}): Promise<Response> {
  const documentId = new URL(request.url).searchParams.get('documentId') ?? '';
  return run(request, env, deps, (rest, uid, email) => listAnalysisReports(rest, reportStoreFor(env, deps), uid, email, matterId, documentId), 200);
}

function reportStoreFor(env: CaseEnv, deps: Deps): ReportStore {
  return deps.reportStore ?? supabaseReportStore(env, deps.fetcher || fetch);
}

async function withBody(request: Request, env: CaseEnv, deps: Deps, action: (rest: Rest, uid: string, email: string | null, body: Record<string, any>) => Promise<unknown>) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ code: 'INVALID_REQUEST', error: 'A JSON request body is required.' }, { status: 400, headers: { 'Cache-Control': 'no-store' } });
  }
  return run(request, env, deps, (rest, uid, email) => action(rest, uid, email, bodyObject(body)), 200);
}
