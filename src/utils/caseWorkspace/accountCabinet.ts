/**
 * Keeps the analyzer's document cabinet with the signed-in account, not with one browser.
 *
 * The cabinet itself (file list, reports) is a per-browser copy in localStorage. The account's lasting copy is the
 * case workspace on the server: original documents, their extracted text and full reports, all reached only through
 * owner-checked routes (see functions/api/_case-documents.ts and _case-analysis-reports.ts).
 *
 * Two jobs run when a parent opens the analyzer signed in:
 *  1. Load: documents saved to the account that this browser does not have are added to the cabinet, with their
 *     latest Quick Review and Forensic Deep Scan reports. Nothing is written to the server and no analysis is run.
 *  2. Move, once per account per browser: documents this browser holds for the signed-in account that the account
 *     does not have yet are queued for saving, with their reports. The queue is the existing durable queue, which is
 *     bound to the account that queued each job and retries on failure.
 *
 * Only this account's own browser data is ever moved: the cabinet is stored under a key that includes the account's
 * Firebase uid, so another person's data on a shared computer is never read here.
 */
import { stableHash } from './analysisToWorkspace';
import { documentKeyFor, looksLikeRawFile, readSelectedCaseId, type SyncStorage } from './syncClient';

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** The cabinet fields this module reads and writes. The analyzer's own file type has these and more. */
export interface CabinetFile {
  id: string;
  name: string;
  size: number;
  mimeType: string;
  category: string;
  uploadedAt: string;
  content: string;
  originalContent?: string;
  analysisStatus: 'pending' | 'analyzing' | 'completed' | 'failed';
  analysisReport?: unknown;
  /** Set on files loaded from the account: the server record they came from. */
  accountDocumentId?: string;
}

/** A document as listed by GET /api/workspace/cases/:id/documents. */
export interface AccountDocument {
  id: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  hasExtractedText: boolean;
  documentKey: string | null;
  createdAt: string;
}

interface SavedReport { analysisId: string; mode: 'basic' | 'deep'; savedAt: string | null; report: Record<string, unknown> }

export interface LoadedDocument {
  file: CabinetFile;
  deepReport: Record<string, unknown> | null;
}

export type LoadOutcome =
  | { status: 'loaded'; caseId: string; documents: LoadedDocument[]; listed: AccountDocument[]; unreadable: number }
  | { status: 'no-case' }
  | { status: 'failed'; reason: string };

export const ACCOUNT_FILE_PREFIX = 'account-';
/** Per-account record of the browser files already handed to the save queue, so the move runs once per file. */
export const MOVED_KEY_PREFIX = 'OPA_CABINET_MOVED_';

async function jsonOf(res: Response): Promise<any> {
  try { return await res.json(); } catch { return null; }
}

/** Same rule the analyzer uses when a file is uploaded, so a loaded document lands in the same folder. */
export function categoryForName(name: string): string {
  const n = name.toLowerCase();
  if (n.includes('cas') || n.includes('notice') || n.includes('letter') || n.includes('report') || n.includes('visit')) return 'CAS Correspondence';
  if (n.includes('court') || n.includes('brief') || n.includes('affidavit') || n.includes('motion') || n.includes('form') || n.includes('rule')) return 'Court Filings';
  if (n.includes('police') || n.includes('medical') || n.includes('school') || n.includes('therapy')) return 'Children Services';
  return 'Evidence & Loggers';
}

/** The name the server keeps (see safeFilename on the server), so a local file and its saved copy compare equal. */
export function serverFilename(name: string): string {
  return name.replace(/[\u0000-\u001f\u007f\\/:*?"<>|]/g, '').trim().slice(0, 255);
}

/** The case this browser works in: the selected one if the account still owns it, otherwise the account's first. */
export async function pickAccountCase(apiFetch: Fetch, storage: SyncStorage): Promise<string | null> {
  const res = await apiFetch('/api/review-matters');
  if (!res.ok) throw new Error(`cases-http-${res.status}`);
  const body = await jsonOf(res);
  const items: { id: string }[] = Array.isArray(body?.items) ? body.items : [];
  if (items.length === 0) return null;
  const selected = readSelectedCaseId(storage);
  return items.some(i => i.id === selected) ? selected : items[0].id;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return btoa(binary);
}

/** Latest report of a mode, by the time it was saved. */
function latest(reports: SavedReport[], mode: 'basic' | 'deep'): Record<string, unknown> | null {
  const of = reports.filter(r => r.mode === mode);
  if (of.length === 0) return null;
  of.sort((a, b) => (a.savedAt ?? '').localeCompare(b.savedAt ?? ''));
  return of[of.length - 1].report;
}

async function loadOne(apiFetch: Fetch, caseId: string, doc: AccountDocument): Promise<LoadedDocument | null> {
  const base = `/api/workspace/cases/${encodeURIComponent(caseId)}/documents/${encodeURIComponent(doc.id)}`;
  let content: string | null = null;
  if (doc.hasExtractedText) {
    const res = await apiFetch(`${base}/text`);
    const body = res.ok ? await jsonOf(res) : null;
    if (typeof body?.text === 'string') content = body.text;
  }
  let originalContent: string | undefined;
  if (content === null) {
    // Not analysed yet: the original is needed so this device can analyse it.
    const res = await apiFetch(`${base}/file`);
    if (!res.ok) return null;
    const bytes = new Uint8Array(await res.arrayBuffer());
    content = doc.mimeType === 'text/plain' ? new TextDecoder().decode(bytes) : bytesToBase64(bytes);
  } else if (doc.mimeType !== 'text/plain') {
    // The original is opened from the account when needed; it is not copied into this browser's storage.
    originalContent = undefined;
  }

  let basic: Record<string, unknown> | null = null;
  let deep: Record<string, unknown> | null = null;
  if (doc.documentKey) {
    const res = await apiFetch(`/api/workspace/cases/${encodeURIComponent(caseId)}/analysis-reports?documentId=${encodeURIComponent(doc.documentKey)}`);
    const body = res.ok ? await jsonOf(res) : null;
    const reports: SavedReport[] = Array.isArray(body?.reports)
      ? body.reports.filter((r: any) => r && (r.mode === 'basic' || r.mode === 'deep') && r.report && typeof r.report === 'object')
      : [];
    basic = latest(reports, 'basic');
    deep = latest(reports, 'deep');
  }

  const file: CabinetFile = {
    id: `${ACCOUNT_FILE_PREFIX}${doc.id}`,
    name: doc.filename,
    size: doc.sizeBytes,
    mimeType: doc.mimeType,
    category: categoryForName(doc.filename),
    uploadedAt: doc.createdAt,
    content,
    ...(originalContent ? { originalContent } : {}),
    analysisStatus: basic || deep ? 'completed' : 'pending',
    ...(basic || deep ? { analysisReport: basic ?? deep } : {}),
    accountDocumentId: doc.id,
  };
  return { file, deepReport: deep };
}

/** True when a file in this browser is the same document as one saved to the account. */
export function matchesAccountDocument(file: CabinetFile, doc: AccountDocument): boolean {
  if (file.accountDocumentId === doc.id || file.id === `${ACCOUNT_FILE_PREFIX}${doc.id}`) return true;
  if (serverFilename(file.name) === doc.filename && file.size === doc.sizeBytes) return true;
  if (doc.documentKey && file.content && !looksLikeRawFile(file.content) && documentKeyFor(file.content) === doc.documentKey) return true;
  return false;
}

/**
 * Reads the account's saved documents that `have` does not already hold. Read-only: it never creates a case,
 * never writes, and never calls an analysis or credit route.
 */
export async function loadAccountDocuments(apiFetch: Fetch, storage: SyncStorage, have: CabinetFile[]): Promise<LoadOutcome> {
  try {
    const caseId = await pickAccountCase(apiFetch, storage);
    if (!caseId) return { status: 'no-case' };
    const res = await apiFetch(`/api/workspace/cases/${encodeURIComponent(caseId)}/documents`);
    if (!res.ok) return { status: 'failed', reason: `documents-http-${res.status}` };
    const body = await jsonOf(res);
    const listed: AccountDocument[] = Array.isArray(body?.items) ? body.items : [];
    const missing = listed.filter(doc => !have.some(file => matchesAccountDocument(file, doc)));
    const documents: LoadedDocument[] = [];
    let unreadable = 0;
    for (const doc of missing) {
      const loaded = await loadOne(apiFetch, caseId, doc).catch(() => null);
      if (loaded) documents.push(loaded);
      else unreadable += 1;
    }
    return { status: 'loaded', caseId, documents, listed, unreadable };
  } catch (error) {
    return { status: 'failed', reason: error instanceof Error ? error.message : 'unexpected' };
  }
}

export interface MoveJob {
  attach?: { filename: string; mimeType: string; originalContent: string; extractedText: string };
  basic?: { report: Record<string, any>; text: string };
  deep?: { report: Record<string, any>; text: string };
}

function readMoved(storage: SyncStorage, uid: string): Set<string> {
  try {
    const raw = storage.get(MOVED_KEY_PREFIX + uid);
    const parsed = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(parsed) ? parsed.filter((v: unknown) => typeof v === 'string') : []);
  } catch {
    return new Set();
  }
}

export function markMoved(storage: SyncStorage, uid: string, fileIds: string[]): void {
  const moved = readMoved(storage, uid);
  fileIds.forEach(id => moved.add(id));
  try { storage.set(MOVED_KEY_PREFIX + uid, JSON.stringify([...moved])); } catch { /* the queue is idempotent; a repeat is harmless */ }
}

/**
 * What this browser should hand to the save queue for the signed-in account: its own files that the account does not
 * have and that were not handed over before. Sample documents and files loaded from the account are never moved.
 */
export function planMove(
  uid: string, storage: SyncStorage, files: CabinetFile[], deepReports: Record<string, unknown>, listed: AccountDocument[],
): { fileId: string; job: MoveJob }[] {
  const moved = readMoved(storage, uid);
  const plan: { fileId: string; job: MoveJob }[] = [];
  for (const file of files) {
    if (file.id.startsWith('preloaded-') || file.id.startsWith(ACCOUNT_FILE_PREFIX) || file.accountDocumentId) continue;
    if (moved.has(file.id)) continue;
    if (listed.some(doc => matchesAccountDocument(file, doc))) continue;
    const text = file.content && !looksLikeRawFile(file.content) ? file.content : '';
    const original = file.originalContent ?? file.content;
    const job: MoveJob = {};
    if (original) job.attach = { filename: file.name, mimeType: file.mimeType, originalContent: original, extractedText: text };
    const basic = file.analysisReport;
    if (text && basic && typeof basic === 'object') job.basic = { report: basic as Record<string, any>, text };
    const deep = deepReports[file.id];
    if (text && deep && typeof deep === 'object') job.deep = { report: deep as Record<string, any>, text };
    if (job.attach || job.basic || job.deep) plan.push({ fileId: file.id, job });
  }
  return plan;
}

/** Adds loaded documents to a cabinet, never twice and never over a file the cabinet already has. */
export function mergeLoaded<T extends CabinetFile>(current: T[], loaded: LoadedDocument[]): T[] {
  const ids = new Set(current.map(f => f.id));
  const additions = loaded.map(l => l.file).filter(f => !ids.has(f.id));
  return additions.length ? [...current, ...(additions as T[])] : current;
}

/** A short fingerprint for logs and tests; never includes document content. */
export function cabinetFingerprint(files: CabinetFile[]): string {
  return stableHash(files.map(f => f.id).sort().join('|'));
}
