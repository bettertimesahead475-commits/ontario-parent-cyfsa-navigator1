/**
 * Browser side of analyzer-to-workspace synchronization.
 *
 * Called when a Basic Review or Forensic Deep Scan completes. It only reads what the analysis already
 * produced (the report and the extracted text). It never calls a model. Delivery is queued in the durable
 * queue (durableQueue.ts) and retried there; the server is idempotent by analysisId, so a retry cannot
 * duplicate points. This module only prepares a payload and sends one; it keeps no queue of its own.
 */
import { dedupeWithinAnalysis, mapAnalysisToWorkspace, stableHash } from './analysisToWorkspace';

export const SELECTED_CASE_KEY = 'OPA_SELECTED_CASE_ID';
/** Legacy localStorage queue. Read once by durableQueue to move any entries into the durable store; never written. */
export const LEGACY_SYNC_QUEUE_KEY = 'OPA_CASE_SYNC_QUEUE';
const DEFAULT_CASE_TITLE = 'My case';

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface SyncStorage {
  get(key: string): string | null;
  set(key: string, value: string): void;
  remove(key: string): void;
}

export interface SyncDeps {
  apiFetch: Fetch;
  storage: SyncStorage;
  /**
   * The case a queued job was bound to when it was created. When set, the job is sent only there and is never
   * moved to another case; a case that no longer belongs to the account fails visibly instead.
   */
  caseId?: string | null;
}

export interface AnalysisSyncPayload {
  analysisId: string;
  mode: 'basic' | 'deep';
  documentId: string;
  items: unknown[];
}

/** A full analysis report, kept on the server so it can be recovered on another device. */
export interface ReportSyncPayload {
  analysisId: string;
  mode: 'basic' | 'deep';
  documentId: string;
  report: Record<string, unknown>;
}

export type PrepareOutcome = { status: 'ready'; payload: AnalysisSyncPayload } | { status: 'skipped'; reason: string };

export type SendOutcome =
  | { status: 'synced'; caseId: string; inserted: number; duplicates: number; conflicts: number; alreadySynced: boolean }
  | { status: 'failed'; reason: string };

/** Stable identity of a document: the same extracted text always gives the same key, across sessions. */
export function documentKeyFor(text: string): string {
  return `doc-${stableHash(text.trim())}`;
}

/** Text that is still raw file data has not been extracted, so it must not be analysed here. */
export function looksLikeRawFile(text: string): boolean {
  const head = text.slice(0, 100);
  return head.startsWith('JVBER') || /^[A-Za-z0-9+/=]{100,}/.test(head);
}

export function readSelectedCaseId(storage: SyncStorage): string | null {
  try { return storage.get(SELECTED_CASE_KEY); } catch { return null; }
}

export function writeSelectedCaseId(storage: SyncStorage, caseId: string): void {
  try { storage.set(SELECTED_CASE_KEY, caseId); } catch { /* storage unavailable: selection is per visit */ }
}

async function jsonOf(res: Response): Promise<any> {
  try { return await res.json(); } catch { return null; }
}

/** Selected case if it still exists for this account; otherwise the first case; otherwise a new one. */
export async function resolveCase(deps: SyncDeps): Promise<string> {
  if (deps.caseId) return deps.caseId;
  const selected = readSelectedCaseId(deps.storage);
  if (selected) {
    const list = await deps.apiFetch('/api/review-matters');
    const body = list.ok ? await jsonOf(list) : null;
    if (body?.items?.some((i: any) => i.id === selected)) return selected;
    if (body?.items?.length) {
      writeSelectedCaseId(deps.storage, body.items[0].id);
      return body.items[0].id;
    }
  } else {
    const list = await deps.apiFetch('/api/review-matters');
    const body = list.ok ? await jsonOf(list) : null;
    if (body?.items?.length) {
      writeSelectedCaseId(deps.storage, body.items[0].id);
      return body.items[0].id;
    }
  }
  const created = await deps.apiFetch('/api/workspace/cases', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: DEFAULT_CASE_TITLE }),
  });
  const body = created.ok ? await jsonOf(created) : null;
  if (!body?.matter?.id) throw new Error('case-unavailable');
  writeSelectedCaseId(deps.storage, body.matter.id);
  return body.matter.id;
}

async function postSync(deps: SyncDeps, caseId: string, payload: AnalysisSyncPayload): Promise<Response> {
  return deps.apiFetch(`/api/workspace/cases/${encodeURIComponent(caseId)}/analysis-sync`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
}

/** Builds the sync payload from a completed analysis. Pure apart from hashing; never calls the network. */
export function prepareAnalysisSync(input: { mode: 'basic' | 'deep'; report: Record<string, any>; text: string }): PrepareOutcome {
  if (!input.text || !input.text.trim()) return { status: 'skipped', reason: 'no-extracted-text' };
  if (looksLikeRawFile(input.text)) return { status: 'skipped', reason: 'text-not-extracted' };
  const documentId = documentKeyFor(input.text);
  const analysisId = `${input.mode}-${stableHash(JSON.stringify(input.report))}`;
  const items = dedupeWithinAnalysis(
    mapAnalysisToWorkspace(input.report, { documentId, text: input.text }, { id: analysisId, mode: input.mode }).items,
  );
  return { status: 'ready', payload: { analysisId, mode: input.mode, documentId, items } };
}

/**
 * Sends one prepared payload to the selected case. Never throws. A 404 means the stored case belongs to
 * another account, so the case is chosen again once.
 */
export async function sendAnalysisSync(payload: AnalysisSyncPayload, deps: SyncDeps): Promise<SendOutcome> {
  try {
    let caseId = await resolveCase(deps);
    let res = await postSync(deps, caseId, payload);
    if (res.status === 404) {
      // A bound job never moves to another case. Its case is gone for this account, so the failure is shown.
      if (deps.caseId) return { status: 'failed', reason: 'http-404' };
      writeSelectedCaseId(deps.storage, '');
      caseId = await resolveCase(deps);
      res = await postSync(deps, caseId, payload);
    }
    if (!res.ok) return { status: 'failed', reason: `http-${res.status}` };
    const body = await jsonOf(res);
    return {
      status: 'synced',
      caseId,
      inserted: Number(body?.inserted ?? 0),
      duplicates: Number(body?.duplicates ?? 0),
      conflicts: Number(body?.conflicts ?? 0),
      alreadySynced: Boolean(body?.alreadySynced),
    };
  } catch (error) {
    return { status: 'failed', reason: error instanceof Error && error.message === 'case-unavailable' ? 'case-unavailable' : 'network' };
  }
}

/** Sends one full report to the selected case. Never throws. A repeat of the same analysis is reported as saved. */
export async function sendReportSync(payload: ReportSyncPayload, deps: SyncDeps): Promise<{ status: 'synced' } | { status: 'failed'; reason: string }> {
  try {
    let caseId = await resolveCase(deps);
    const post = (id: string) => deps.apiFetch(`/api/workspace/cases/${encodeURIComponent(id)}/analysis-reports`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    });
    let res = await post(caseId);
    if (res.status === 404 && !deps.caseId) {
      writeSelectedCaseId(deps.storage, '');
      caseId = await resolveCase(deps);
      res = await post(caseId);
    }
    if (!res.ok) return { status: 'failed', reason: `http-${res.status}` };
    return { status: 'synced' };
  } catch (error) {
    return { status: 'failed', reason: error instanceof Error && error.message === 'case-unavailable' ? 'case-unavailable' : 'network' };
  }
}

/** localStorage adapter for the selected-case key. Every call is guarded, so blocked storage never breaks an analysis. */
export const browserSyncStorage: SyncStorage = {
  get: key => (typeof localStorage === 'undefined' ? null : localStorage.getItem(key)),
  set: (key, value) => { if (typeof localStorage !== 'undefined') localStorage.setItem(key, value); },
  remove: key => { if (typeof localStorage !== 'undefined') localStorage.removeItem(key); },
};

const ATTACHABLE_TYPES = new Set([
  'application/pdf', 'text/plain', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'image/png', 'image/jpeg', 'image/webp', 'image/heic', 'image/heif',
]);
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * True when a file can be kept with the account as it is: a supported type and its original bytes in hand.
 * Lets callers skip files that never could be (an audio recording's transcript, say) without queueing a job
 * that would only show up as a failed save.
 */
export function canAttachOriginal(input: { mimeType: string; originalContent: string | null | undefined }): boolean {
  if (!ATTACHABLE_TYPES.has(input.mimeType) || !input.originalContent) return false;
  return input.mimeType === 'text/plain' || BASE64.test(input.originalContent.slice(0, 4096));
}

export type AttachOutcome =
  | { status: 'attached'; documentId: string | null; duplicate: boolean }
  | { status: 'skipped'; reason: string }
  | { status: 'failed'; reason: string };

function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/**
 * Keeps the original upload with the case once its analysis completes. The parent never uploads it
 * again: the analysis already holds the bytes. Identical content already in the case is recognised by
 * the server and not stored twice. Never throws; a failure never affects the analysis result.
 */
export async function attachOriginalDocument(
  input: { filename: string; mimeType: string; originalContent: string | null | undefined; extractedText: string },
  deps: SyncDeps,
): Promise<AttachOutcome> {
  try {
    if (!ATTACHABLE_TYPES.has(input.mimeType)) return { status: 'skipped', reason: 'unsupported-type' };
    if (!input.originalContent) return { status: 'skipped', reason: 'no-original' };
    let contentBase64: string;
    if (input.mimeType === 'text/plain') {
      contentBase64 = utf8ToBase64(input.originalContent);
    } else {
      if (!BASE64.test(input.originalContent.slice(0, 4096))) return { status: 'skipped', reason: 'original-not-base64' };
      contentBase64 = input.originalContent;
    }
    const caseId = await resolveCase(deps);
    const res = await deps.apiFetch(`/api/workspace/cases/${encodeURIComponent(caseId)}/documents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        filename: input.filename,
        mimeType: input.mimeType,
        contentBase64,
        extractedText: input.extractedText || undefined,
      }),
    });
    const body = await jsonOf(res);
    if (!res.ok) return { status: 'failed', reason: `http-${res.status}` };
    return { status: 'attached', documentId: body?.document?.id ?? null, duplicate: body?.duplicate === true };
  } catch {
    return { status: 'failed', reason: 'unexpected' };
  }
}
