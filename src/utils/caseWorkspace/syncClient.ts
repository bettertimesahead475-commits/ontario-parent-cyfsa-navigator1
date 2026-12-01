/**
 * Browser side of analyzer-to-workspace synchronization.
 *
 * Called when a Basic Review or Forensic Deep Scan completes. It only reads what the analysis already
 * produced (the report and the extracted text). It never calls a model. Failures are queued and retried
 * later; the server is idempotent, so a retry cannot duplicate points.
 */
import { dedupeWithinAnalysis, mapAnalysisToWorkspace, stableHash } from './analysisToWorkspace';

export const SELECTED_CASE_KEY = 'OPA_SELECTED_CASE_ID';
export const SYNC_QUEUE_KEY = 'OPA_CASE_SYNC_QUEUE';
const MAX_QUEUE = 20;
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
}

export type SyncOutcome =
  | { status: 'synced'; caseId: string; inserted: number; duplicates: number; conflicts: number; alreadySynced: boolean }
  | { status: 'queued'; reason: string }
  | { status: 'skipped'; reason: string };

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
async function resolveCase(deps: SyncDeps): Promise<string> {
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

function readQueue(storage: SyncStorage): { caseId: string; payload: unknown }[] {
  try {
    const parsed = JSON.parse(storage.get(SYNC_QUEUE_KEY) || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch { return []; }
}

function writeQueue(storage: SyncStorage, queue: { caseId: string; payload: unknown }[]): void {
  try {
    if (queue.length === 0) storage.remove(SYNC_QUEUE_KEY);
    else storage.set(SYNC_QUEUE_KEY, JSON.stringify(queue.slice(-MAX_QUEUE)));
  } catch { /* storage full or blocked: the next completed analysis will sync the same points again */ }
}

async function postSync(deps: SyncDeps, caseId: string, payload: unknown): Promise<Response> {
  return deps.apiFetch(`/api/workspace/cases/${encodeURIComponent(caseId)}/analysis-sync`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
}

/** Retry queued syncs. Returns how many were applied. Safe to call repeatedly. */
export async function flushSyncQueue(deps: SyncDeps): Promise<number> {
  let applied = 0;
  const remaining: { caseId: string; payload: unknown }[] = [];
  for (const entry of readQueue(deps.storage)) {
    try {
      const res = await postSync(deps, entry.caseId, entry.payload);
      if (res.ok) applied += 1; else remaining.push(entry);
    } catch {
      remaining.push(entry);
    }
  }
  writeQueue(deps.storage, remaining);
  return applied;
}

/**
 * Apply one completed analysis to the selected case. Returns what happened; never throws, so the
 * analyzer's own report display is never affected.
 */
export async function syncCompletedAnalysis(
  input: { mode: 'basic' | 'deep'; report: Record<string, any>; text: string },
  deps: SyncDeps,
): Promise<SyncOutcome> {
  try {
    if (!input.text || !input.text.trim()) return { status: 'skipped', reason: 'no-extracted-text' };
    if (looksLikeRawFile(input.text)) return { status: 'skipped', reason: 'text-not-extracted' };

    const documentId = documentKeyFor(input.text);
    const analysisId = `${input.mode}-${stableHash(JSON.stringify(input.report))}`;
    const items = dedupeWithinAnalysis(
      mapAnalysisToWorkspace(input.report, { documentId, text: input.text }, { id: analysisId, mode: input.mode }).items,
    );
    const payload = { analysisId, mode: input.mode, documentId, items };

    // Earlier failures go first, so the queue drains in order.
    await flushSyncQueue(deps);

    let caseId: string;
    try {
      caseId = await resolveCase(deps);
    } catch {
      return { status: 'queued', reason: 'case-unavailable' };
    }
    let res = await postSync(deps, caseId, payload);
    if (res.status === 404) {
      // The stored case is not this account's (for example, another account used this browser).
      writeSelectedCaseId(deps.storage, '');
      caseId = await resolveCase(deps);
      res = await postSync(deps, caseId, payload);
    }
    if (!res.ok) {
      writeQueue(deps.storage, [...readQueue(deps.storage), { caseId, payload }]);
      return { status: 'queued', reason: `sync-${res.status}` };
    }
    const body = await jsonOf(res);
    return {
      status: 'synced',
      caseId,
      inserted: Number(body?.inserted ?? 0),
      duplicates: Number(body?.duplicates ?? 0),
      conflicts: Number(body?.conflicts ?? 0),
      alreadySynced: Boolean(body?.alreadySynced),
    };
  } catch {
    return { status: 'queued', reason: 'network' };
  }
}

/** localStorage adapter for the sync. Every call is guarded, so a blocked storage never breaks an analysis. */
export const browserSyncStorage: SyncStorage = {
  get: key => (typeof localStorage === 'undefined' ? null : localStorage.getItem(key)),
  set: (key, value) => { if (typeof localStorage !== 'undefined') localStorage.setItem(key, value); },
  remove: key => { if (typeof localStorage !== 'undefined') localStorage.removeItem(key); },
};

/** Fire-and-forget entry point for the analyzer. It never awaits, never throws, and changes no analysis state. */
export function syncAnalysisToWorkspace(input: { mode: 'basic' | 'deep'; report: Record<string, any>; text: string }, fetcher: Fetch): void {
  void syncCompletedAnalysis(input, { apiFetch: fetcher, storage: browserSyncStorage }).catch(() => undefined);
}

const ATTACHABLE_TYPES = new Set(['application/pdf', 'text/plain', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document']);
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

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

/** Fire-and-forget entry point for the analyzer. Never awaits, never throws, changes no analysis state. */
export function attachOriginalToWorkspace(
  input: { filename: string; mimeType: string; originalContent: string | null | undefined; extractedText: string },
  fetcher: Fetch,
): void {
  void attachOriginalDocument(input, { apiFetch: fetcher, storage: browserSyncStorage }).catch(() => undefined);
}
