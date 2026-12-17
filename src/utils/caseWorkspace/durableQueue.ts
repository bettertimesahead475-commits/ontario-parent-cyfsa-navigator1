/**
 * Durable queue for everything the analyzer hands to the case: original documents and analysis results.
 *
 * Originals can be up to 15 MB, which is too large for localStorage, so jobs are kept in IndexedDB when the
 * browser provides it. Each job survives a closed tab, a failed request or a reload, and is retried with
 * backoff. A job is identified by its content (attachments) or by its analysis id (analysis syncs), so the
 * same item is queued and saved only once. Nothing is dropped: a job that cannot be sent stays visible as
 * failed until the parent retries it or it is removed after it has been saved.
 *
 * Isolation (added for release): every job is bound to the signed-in account that queued it and to the case
 * selected at that time. A job is sent only while that same account is signed in, and only to its bound case.
 * A shared browser therefore cannot send one customer's documents to another customer's case.
 * Saved jobs drop their document bytes at once; only the small record that prevents a repeat remains.
 *
 * States a parent can see: waiting (will retry), saved, failed (needs a retry), and an overall storage note
 * when this browser cannot keep jobs across a reload.
 */
import { stableHash } from './analysisToWorkspace';
import {
  attachOriginalDocument, browserSyncStorage, LEGACY_SYNC_QUEUE_KEY, prepareAnalysisSync, readSelectedCaseId, sendAnalysisSync, sendReportSync,
  type AnalysisSyncPayload, type AttachOutcome, type ReportSyncPayload, type SyncDeps, type SyncStorage,
} from './syncClient';

export type AttachInput = { filename: string; mimeType: string; originalContent: string | null | undefined; extractedText: string };

export type JobKind = 'attachment' | 'analysis' | 'report';

export interface AttachJob {
  key: string;
  kind: JobKind;
  status: 'pending' | 'saved' | 'failed';
  attempts: number;
  nextAttemptAt: number;
  lastError: string | null;
  savedAt: number | null;
  createdAt: number;
  /** Signed-in account (Firebase uid) that queued the job. Only that account can send it. */
  owner: string;
  /** Case selected when the job was queued. The job is sent only there. Null when none was selected. */
  caseId: string | null;
  /** AttachInput or AnalysisSyncPayload while pending or failed. Null once saved (bytes are removed). */
  input: AttachInput | AnalysisSyncPayload | ReportSyncPayload | null;
}

export interface JobStore {
  list(): Promise<AttachJob[]>;
  put(job: AttachJob): Promise<void>;
  remove(key: string): Promise<void>;
  /** 'durable' when jobs survive a reload; 'memory' when they do not. */
  readonly persistence: 'durable' | 'memory';
}

export const MAX_ATTEMPTS = 8;
const BASE_DELAY_MS = 30_000;
const MAX_DELAY_MS = 60 * 60_000;
const KEEP_SAVED_MS = 7 * 24 * 60 * 60_000;

let ownerProvider: () => string | null = () => null;

/**
 * Set once by the app to report the signed-in account. Until it is set, nothing is queued or sent, so no document
 * can be attached to a case without an account to own it.
 */
export function setQueueOwnerProvider(provider: () => string | null): void {
  ownerProvider = provider;
}

export function currentQueueOwner(): string | null {
  try {
    const uid = ownerProvider();
    return typeof uid === 'string' && uid.length > 0 ? uid : null;
  } catch {
    return null;
  }
}

/**
 * Same file, same content, same key. Filename is part of it, so two files with the same text stay separate.
 * A save that carries the document's text gets its own key, so the save made at upload (no text yet) never blocks
 * the save made after analysis, which adds the text to the account's copy.
 */
export function jobKeyFor(input: AttachInput): string {
  const content = input.originalContent ?? '';
  const withText = input.extractedText && input.extractedText.trim() ? '-t' : '';
  return `att-${stableHash(input.filename)}-${stableHash(content)}-${content.length}${withText}`;
}

/** One analysis sync per analysis id and document. The server also recognises a repeat by analysisId. */
export function analysisJobKeyFor(payload: AnalysisSyncPayload): string {
  return `an-${payload.analysisId}-${payload.documentId}`;
}

/** One full-report save per analysis id and document, like the point sync. */
export function reportJobKeyFor(payload: ReportSyncPayload): string {
  return `rp-${payload.analysisId}-${payload.documentId}`;
}

/** The stored key includes the owner, so two accounts with the same document keep separate jobs. */
function scopedKey(owner: string, key: string): string {
  return `${owner}~${key}`;
}

export function backoffMs(attempts: number): number {
  return Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** Math.max(0, attempts - 1));
}

export function memoryJobStore(): JobStore {
  const jobs = new Map<string, AttachJob>();
  return {
    persistence: 'memory',
    async list() { return [...jobs.values()].map(j => ({ ...j })); },
    async put(job) { jobs.set(job.key, { ...job }); },
    async remove(key) { jobs.delete(key); },
  };
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** IndexedDB-backed store. Throws when the browser has no usable IndexedDB; callers then use memoryJobStore. */
export async function indexedDbJobStore(factory: IDBFactory | undefined = globalThis.indexedDB): Promise<JobStore> {
  if (!factory) throw new Error('indexeddb-unavailable');
  const open = factory.open('cyfsa-case-queue', 1);
  open.onupgradeneeded = () => {
    if (!open.result.objectStoreNames.contains('jobs')) open.result.createObjectStore('jobs', { keyPath: 'key' });
  };
  const db = await request(open);
  // A write counts only once its transaction has committed, so a reload cannot lose it.
  const run = <T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const tx = db.transaction('jobs', mode);
      const req = fn(tx.objectStore('jobs'));
      let result: T;
      req.onsuccess = () => { result = req.result; };
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error('transaction-aborted'));
    });
  return {
    persistence: 'durable',
    list: () => run<AttachJob[]>('readonly', s => s.getAll() as IDBRequest<AttachJob[]>),
    put: async job => { await run('readwrite', s => s.put(job)); },
    remove: async key => { await run('readwrite', s => s.delete(key)); },
  };
}

/**
 * Wraps a durable store so that a refused write (storage full, quota, private mode) never loses a job: it is kept
 * in memory for this page and the store reports 'memory' until a write succeeds again. Nothing is dropped silently.
 */
export function withMemoryFallback(store: JobStore): JobStore {
  const overflow = new Map<string, AttachJob>();
  let degraded = false;
  return {
    get persistence(): 'durable' | 'memory' {
      return degraded || overflow.size > 0 ? 'memory' : store.persistence;
    },
    async list() {
      let durable: AttachJob[] = [];
      try { durable = await store.list(); } catch { degraded = true; }
      const keys = new Set(durable.map(j => j.key));
      return [...durable, ...[...overflow.values()].filter(j => !keys.has(j.key))];
    },
    async put(job) {
      try {
        await store.put(job);
        overflow.delete(job.key);
      } catch {
        degraded = true;
        overflow.set(job.key, { ...job });
      }
    },
    async remove(key) {
      overflow.delete(key);
      try { await store.remove(key); } catch { degraded = true; }
    },
  };
}

let defaultStore: Promise<JobStore> | null = null;
/** The browser's store: IndexedDB if it works, otherwise memory (the status line says so). */
export function defaultJobStore(): Promise<JobStore> {
  defaultStore ??= indexedDbJobStore().then(withMemoryFallback).catch(() => memoryJobStore());
  return defaultStore;
}

async function enqueue(
  store: JobStore, kind: JobKind, key: string, input: AttachJob['input'], now: number, caseId: string | null,
): Promise<AttachJob> {
  const owner = currentQueueOwner();
  if (!owner) throw new Error('no-owner');
  const stored = scopedKey(owner, key);
  const existing = (await store.list()).find(j => j.key === stored);
  if (existing?.status === 'saved') return existing;
  // A job keeps the case it was first bound to while it is unsaved. Queuing the same item again after the parent
  // selected another case must not move it: the case it was queued for is the only one it is ever sent to.
  const boundCaseId = existing?.caseId ?? caseId;
  const job: AttachJob = {
    key: stored, kind, status: 'pending', attempts: 0, nextAttemptAt: now, lastError: null, savedAt: null,
    createdAt: existing?.createdAt ?? now, owner, caseId: boundCaseId, input,
  };
  await store.put(job);
  return job;
}

/** Queue one original for the signed-in account. A document already saved is not queued again. */
export function enqueueAttachment(store: JobStore, input: AttachInput, now = Date.now(), caseId: string | null = null): Promise<AttachJob> {
  return enqueue(store, 'attachment', jobKeyFor(input), input, now, caseId);
}

/** Queue one analysis sync for the signed-in account. A sync already saved is not queued again. */
export function enqueueAnalysis(store: JobStore, payload: AnalysisSyncPayload, now = Date.now(), caseId: string | null = null): Promise<AttachJob> {
  return enqueue(store, 'analysis', analysisJobKeyFor(payload), payload, now, caseId);
}

/** Queue one full-report save for the signed-in account. A report already saved is not queued again. */
export function enqueueReport(store: JobStore, payload: ReportSyncPayload, now = Date.now(), caseId: string | null = null): Promise<AttachJob> {
  return enqueue(store, 'report', reportJobKeyFor(payload), payload, now, caseId);
}

/**
 * The old localStorage queue is no longer moved. Its entries carry no account, so moving them would hand one customer's
 * analysis results to whichever account signs in next. The key is left in place for manual handling.
 * Returns 0 and never touches storage.
 */
export async function migrateLegacySyncQueue(_store: JobStore, _storage: SyncStorage = browserSyncStorage, _now = Date.now()): Promise<number> {
  return 0;
}

/** What is left in the old localStorage queue. Read-only: nothing is sent, moved or changed. */
export interface LegacyQueueSummary { present: boolean; entries: number | null }

export function inspectLegacySyncQueue(storage: SyncStorage = browserSyncStorage): LegacyQueueSummary {
  try {
    const raw = storage.get(LEGACY_SYNC_QUEUE_KEY);
    if (raw === null || raw === undefined) return { present: false, entries: null };
    const parsed: unknown = JSON.parse(raw);
    return { present: true, entries: Array.isArray(parsed) ? parsed.length : null };
  } catch {
    // Present but unreadable (or storage blocked): still shown, so the person can remove it.
    return { present: true, entries: null };
  }
}

/**
 * Deletes the old queue on the person's explicit request. It is never assigned to an account and never sent, because
 * its entries carry no owner. Returns true when the key was removed.
 */
export function discardLegacySyncQueue(storage: SyncStorage = browserSyncStorage): boolean {
  try {
    storage.remove(LEGACY_SYNC_QUEUE_KEY);
    return storage.get(LEGACY_SYNC_QUEUE_KEY) === null;
  } catch {
    return false;
  }
}

let chain: Promise<unknown> = Promise.resolve();
/** One flush at a time per page, so two triggers cannot send the same job twice. */
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const run = chain.then(fn, fn);
  chain = run.catch(() => undefined);
  return run;
}

interface JobOutcome { saved: boolean; reason: string; permanent: boolean }

/** A failure that retrying cannot fix: a refusal from the server (not a timeout or rate limit), or a file the workspace does not keep. */
function permanentReason(reason: string): boolean {
  const m = /^http-(\d{3})$/.exec(reason);
  if (!m) return false;
  const code = Number(m[1]);
  return code >= 400 && code < 500 && code !== 408 && code !== 429;
}

async function runJob(job: AttachJob, deps: SyncDeps): Promise<JobOutcome> {
  if (job.input === null) return { saved: false, reason: 'input-missing', permanent: true };
  const bound: SyncDeps = { ...deps, caseId: job.caseId };
  if (job.kind === 'report') {
    const outcome = await sendReportSync(job.input as ReportSyncPayload, bound).catch(() => ({ status: 'failed' as const, reason: 'network' }));
    if (outcome.status === 'synced') return { saved: true, reason: '', permanent: false };
    return { saved: false, reason: outcome.reason, permanent: permanentReason(outcome.reason) };
  }
  if (job.kind === 'analysis') {
    const outcome = await sendAnalysisSync(job.input as AnalysisSyncPayload, bound).catch(() => ({ status: 'failed' as const, reason: 'network' }));
    if (outcome.status === 'synced') return { saved: true, reason: '', permanent: false };
    return { saved: false, reason: outcome.reason, permanent: permanentReason(outcome.reason) };
  }
  const outcome: AttachOutcome = await attachOriginalDocument(job.input as AttachInput, bound).catch((): AttachOutcome => ({ status: 'failed', reason: 'unexpected' }));
  if (outcome.status === 'attached') return { saved: true, reason: '', permanent: false };
  if (outcome.status === 'skipped') return { saved: false, reason: outcome.reason, permanent: true };
  return { saved: false, reason: outcome.reason, permanent: permanentReason(outcome.reason) };
}

export interface FlushResult { saved: number; waiting: number; failed: number; persistence: 'durable' | 'memory' }

/**
 * Attempts every due job that belongs to the signed-in account. Jobs of other accounts are left untouched: they are
 * neither sent nor removed. Safe to call repeatedly; it never throws.
 */
export function flushQueue(store: JobStore, deps: SyncDeps, now = Date.now()): Promise<FlushResult> {
  return serial(async () => {
    const owner = currentQueueOwner();
    try {
      for (const job of await store.list()) {
        if (job.status === 'saved' && job.savedAt !== null && now - job.savedAt > KEEP_SAVED_MS) await store.remove(job.key);
      }
      for (const job of await store.list()) {
        // Re-read the signed-in account for every job: a sign-out or switch during this flush stops sending at once.
        if (!owner || currentQueueOwner() !== owner || job.owner !== owner) continue;
        if (job.status !== 'pending' || job.nextAttemptAt > now) continue;
        const outcome = await runJob(job, deps);
        if (outcome.saved) {
          await store.put({ ...job, status: 'saved', savedAt: now, lastError: null, input: null });
        } else if (outcome.permanent) {
          await store.put({ ...job, status: 'failed', lastError: outcome.reason });
        } else {
          const attempts = job.attempts + 1;
          if (attempts >= MAX_ATTEMPTS) {
            await store.put({ ...job, status: 'failed', attempts, lastError: outcome.reason });
          } else {
            await store.put({ ...job, attempts, nextAttemptAt: now + backoffMs(attempts), lastError: outcome.reason });
          }
        }
      }
    } catch {
      // Storage refused: nothing is lost, because the job is still in the store or was never written.
    }
    return summarize(store, owner);
  });
}

async function summarize(store: JobStore, owner: string | null): Promise<FlushResult> {
  const all = await store.list().catch(() => [] as AttachJob[]);
  const jobs = all.filter(j => owner !== null && j.owner === owner);
  return {
    saved: jobs.filter(j => j.status === 'saved').length,
    waiting: jobs.filter(j => j.status === 'pending').length,
    failed: jobs.filter(j => j.status === 'failed').length,
    persistence: store.persistence,
  };
}

/** Failed jobs of the signed-in account become due again, with their attempts reset. The parent asked for this. */
export async function retryFailedJobs(store: JobStore, now = Date.now()): Promise<void> {
  const owner = currentQueueOwner();
  if (!owner) return;
  for (const job of await store.list()) {
    // A record with no input (an analysis without readable text) cannot be sent again, so it stays failed.
    if (job.status === 'failed' && job.owner === owner && job.input !== null) {
      await store.put({ ...job, status: 'pending', attempts: 0, nextAttemptAt: now, lastError: null });
    }
  }
}

/** Queue, then try now. Never awaited by the analyzer, never throws. */
export async function queueAttachment(input: AttachInput, fetcher: SyncDeps['apiFetch']): Promise<void> {
  const store = await defaultJobStore();
  const deps: SyncDeps = { apiFetch: fetcher, storage: browserSyncStorage };
  await enqueueAttachment(store, input, Date.now(), readSelectedCaseId(browserSyncStorage));
  await flushQueue(store, deps);
}

/** Fire-and-forget entry point for the analyzer: queues the original document with its case. */
export function attachOriginalToWorkspace(input: AttachInput, fetcher: SyncDeps['apiFetch']): void {
  void queueAttachment(input, fetcher).catch(() => undefined);
}

/**
 * Fire-and-forget entry point for a completed analysis. The payload is written to the durable store before any
 * request, so a closed page or failed request cannot lose it. Skips only what can never be synced (no text).
 */
export function syncAnalysisToWorkspace(input: { mode: 'basic' | 'deep'; report: Record<string, any>; text: string }, fetcher: SyncDeps['apiFetch']): void {
  void (async () => {
    const prepared = prepareAnalysisSync(input);
    const store = await defaultJobStore();
    const deps: SyncDeps = { apiFetch: fetcher, storage: browserSyncStorage };
    await migrateLegacySyncQueue(store, browserSyncStorage);
    if (prepared.status !== 'ready') {
      // Nothing can be synced without readable text, but the parent must still see that the result is not in the case.
      await recordUnsavedAnalysis(store, { mode: input.mode, report: input.report, reason: prepared.reason }, Date.now(), readSelectedCaseId(browserSyncStorage));
      await flushQueue(store, deps);
      return;
    }
    const now = Date.now();
    const caseId = readSelectedCaseId(browserSyncStorage);
    await enqueueAnalysis(store, prepared.payload, now, caseId);
    // The full report is kept on the server too, so it can be recovered on another device.
    await enqueueReport(store, { analysisId: prepared.payload.analysisId, mode: input.mode, documentId: prepared.payload.documentId, report: input.report }, now, caseId);
    await flushQueue(store, deps);
  })().catch(() => undefined);
}

/**
 * Keeps a visible failed record for a completed analysis that cannot be synced (for example its text was not
 * extracted). It has no input and is never sent, so it is not retried; it stays failed until the parent removes it
 * with the browser data. The report itself stays in this browser.
 */
export async function recordUnsavedAnalysis(
  store: JobStore, input: { mode: 'basic' | 'deep'; report: Record<string, any>; reason: string }, now = Date.now(), caseId: string | null = null,
): Promise<AttachJob> {
  const owner = currentQueueOwner();
  if (!owner) throw new Error('no-owner');
  const key = scopedKey(owner, `an-unsaved-${input.mode}-${stableHash(JSON.stringify(input.report))}`);
  const existing = (await store.list()).find(j => j.key === key);
  if (existing?.status === 'saved') return existing;
  const job: AttachJob = {
    key, kind: 'analysis', status: 'failed', attempts: MAX_ATTEMPTS, nextAttemptAt: now, lastError: input.reason,
    savedAt: null, createdAt: existing?.createdAt ?? now, owner, caseId, input: null,
  };
  await store.put(job);
  return job;
}
