import { sha256Hex } from '../../../shared/sha256';
import type { AnalysisReport } from '../../types';
import { currentQueueOwner } from './durableQueue';

export interface AnalysisWorkspaceTarget {
  owner: string;
  caseId: string | null;
}

export interface LocalDocument {
  filename: string;
  mimeType: string;
  originalContent: string | null;
  uploadedAt?: string;
}

export type WorkspaceMode = 'basic' | 'deep';
export interface LocalWorkspaceRecord extends AnalysisWorkspaceTarget, LocalDocument {
  key: string;
  documentId: string;
  extractedText: string;
  savedAt: string;
  reports: Partial<Record<WorkspaceMode, AnalysisReport>>;
}

export const LOCAL_WORKSPACE_EVENT = 'cyfsa-local-workspace-changed';
const STORE = 'documents';
const keyFor = (target: AnalysisWorkspaceTarget, documentId: string) => JSON.stringify([target.owner, target.caseId, documentId]);
const fallbackKey = (owner: string) => `CYFSA_LOCAL_CASE_FILES_${owner}`;
const selectedKey = (owner: string) => `CYFSA_LOCAL_CASE_SELECTED_${owner}`;

export function readLocalSelectedCase(owner: string): string | null {
  try { return localStorage.getItem(selectedKey(owner)) || null; } catch { return null; }
}

export function writeLocalSelectedCase(owner: string, caseId: string): void {
  if (owner !== currentQueueOwner()) return;
  try { localStorage.setItem(selectedKey(owner), caseId); } catch { /* blocked by browser */ }
}

export function captureAnalysisWorkspaceTarget(): AnalysisWorkspaceTarget | null {
  const owner = currentQueueOwner();
  return owner ? { owner, caseId: readLocalSelectedCase(owner) } : null;
}

export function localDocumentIdentity(document: LocalDocument, reference?: string): string | undefined {
  if (document.originalContent) return sha256Hex(JSON.stringify([document.mimeType, document.originalContent]));
  return reference;
}

// Primary store holds files larger than localStorage's quota, in an origin-local browser database.
// Small files can still be filed locally in browsers that disable IndexedDB. Neither path uses the network.
let db: Promise<IDBDatabase> | undefined;
function openDb(): Promise<IDBDatabase> {
  db ??= new Promise((resolve, reject) => {
    if (!globalThis.indexedDB) { reject(new Error('Browser file storage unavailable')); return; }
    const request = globalThis.indexedDB.open('cyfsa-local-case-workspace', 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: 'key' }).createIndex('owner', 'owner');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('Browser file storage blocked'));
  });
  return db;
}

function readFallback(owner: string): LocalWorkspaceRecord[] {
  const parsed: unknown = JSON.parse(localStorage.getItem(fallbackKey(owner)) || '[]');
  return Array.isArray(parsed) ? parsed.filter(r => r?.owner === owner) : [];
}

function notify(owner: string, error?: string): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(LOCAL_WORKSPACE_EVENT, { detail: { owner, error } }));
}

function buildEntry(
  target: AnalysisWorkspaceTarget, documentId: string, key: string, document: LocalDocument | undefined,
  text: string, result: { mode: WorkspaceMode; report: AnalysisReport } | undefined, existing?: LocalWorkspaceRecord,
): LocalWorkspaceRecord {
  return {
    ...target, documentId, key,
    filename: existing?.filename || document?.filename || 'Recovered document report',
    mimeType: existing?.mimeType || document?.mimeType || 'text/plain',
    originalContent: existing?.originalContent ?? document?.originalContent ?? null,
    uploadedAt: existing?.uploadedAt || document?.uploadedAt,
    extractedText: text || existing?.extractedText || '',
    savedAt: existing?.savedAt || new Date().toISOString(),
    reports: result ? { ...existing?.reports, [result.mode]: result.report } : { ...existing?.reports },
  };
}

/** A completed report and its file remain in the initiating browser and account; no API calls or credits. */
export async function saveBrowserWorkspaceDocument(
  target: AnalysisWorkspaceTarget | null, documentId: string | undefined, document?: LocalDocument, text = '',
  result?: { mode: WorkspaceMode; report: AnalysisReport },
): Promise<void> {
  if (!target || !documentId || target.owner !== currentQueueOwner()) return;
  const key = keyFor(target, documentId);
  const build = (existing?: LocalWorkspaceRecord) => buildEntry(target, documentId, key, document, text, result, existing);
  let storage: IDBDatabase | null;
  try { storage = await openDb(); } catch { storage = null; }
  if (target.owner !== currentQueueOwner()) return;
  try {
    if (storage) {
      await new Promise<void>((resolve, reject) => {
        const tx = storage.transaction(STORE, 'readwrite');
        const store = tx.objectStore(STORE);
        const get = store.get(key);
        get.onsuccess = () => {
          if (target.owner !== currentQueueOwner()) { tx.abort(); return; }
          store.put(build(get.result));
        };
        tx.oncomplete = () => resolve();
        tx.onerror = tx.onabort = () => reject(tx.error);
      });
    } else {
      const records = readFallback(target.owner);
      const old = records.find(r => r.key === key);
      localStorage.setItem(fallbackKey(target.owner), JSON.stringify([...records.filter(r => r.key !== key), build(old)]));
    }
    notify(target.owner);
  } catch {
    if (target.owner === currentQueueOwner()) notify(target.owner, 'This browser could not save a case file. Download your report or original before clearing this session.');
  }
}

export async function listBrowserWorkspaceDocuments(owner: string, caseId: string | null): Promise<LocalWorkspaceRecord[]> {
  return (await listAllBrowserWorkspaceDocuments(owner)).filter(row => row.caseId === null || row.caseId === caseId);
}

/** Every file this signed-in person filed in this browser, in any case. */
export async function listAllBrowserWorkspaceDocuments(owner: string): Promise<LocalWorkspaceRecord[]> {
  if (owner !== currentQueueOwner()) return [];
  let storage: IDBDatabase | null;
  try { storage = await openDb(); } catch { storage = null; }
  if (owner !== currentQueueOwner()) return [];
  const records = storage ? await new Promise<LocalWorkspaceRecord[]>((resolve, reject) => {
    const req = storage.transaction(STORE, 'readonly').objectStore(STORE).index('owner').getAll(owner);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }) : readFallback(owner);
  if (owner !== currentQueueOwner()) return [];
  return records.filter(row => row.owner === owner)
    .sort((a, b) => (a.uploadedAt || a.savedAt).localeCompare(b.uploadedAt || b.savedAt));
}
