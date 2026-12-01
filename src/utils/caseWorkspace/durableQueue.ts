/**
 * Durable queue for keeping original documents with their case.
 *
 * Originals can be up to 15 MB, which is too large for localStorage, so jobs are kept in IndexedDB when the
 * browser provides it. Each job survives a closed tab, a failed request or a reload, and is retried with
 * backoff. A job is identified by its content, so the same document is queued and stored only once.
 *
 * States a parent can see: waiting (will retry), saved, failed (needs a retry), and an overall storage note
 * when this browser cannot keep jobs across a reload.
 */
import { stableHash } from './analysisToWorkspace';
import { attachOriginalDocument, browserSyncStorage, type AttachOutcome, type SyncDeps } from './syncClient';

export type AttachInput = { filename: string; mimeType: string; originalContent: string | null | undefined; extractedText: string };

export interface AttachJob {
  key: string;
  status: 'pending' | 'saved' | 'failed';
  attempts: number;
  nextAttemptAt: number;
  lastError: string | null;
  savedAt: number | null;
  createdAt: number;
  input: AttachInput;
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

/** Same file, same content, same key. Filename is part of it, so two files with the same text stay separate. */
export function jobKeyFor(input: AttachInput): string {
  const content = input.originalContent ?? '';
  return `att-${stableHash(input.filename)}-${stableHash(content)}-${content.length}`;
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

let defaultStore: Promise<JobStore> | null = null;
/** The browser's store: IndexedDB if it works, otherwise memory (the status line says so). */
export function defaultJobStore(): Promise<JobStore> {
  defaultStore ??= indexedDbJobStore().catch(() => memoryJobStore());
  return defaultStore;
}

/** Queue one original. A document already saved is not queued again. */
export async function enqueueAttachment(store: JobStore, input: AttachInput, now = Date.now()): Promise<AttachJob> {
  const key = jobKeyFor(input);
  const existing = (await store.list()).find(j => j.key === key);
  if (existing?.status === 'saved') return existing;
  const job: AttachJob = {
    key, status: 'pending', attempts: 0, nextAttemptAt: now, lastError: null, savedAt: null,
    createdAt: existing?.createdAt ?? now, input,
  };
  await store.put(job);
  return job;
}

let chain: Promise<unknown> = Promise.resolve();
/** One flush at a time per page, so two triggers cannot upload the same job twice. */
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const run = chain.then(fn, fn);
  chain = run.catch(() => undefined);
  return run;
}

/** A failure that retrying cannot fix: a refusal from the server, or a file the workspace does not keep. */
function isPermanent(outcome: AttachOutcome): boolean {
  if (outcome.status === 'skipped') return true;
  if (outcome.status !== 'failed') return false;
  const m = /^http-(\d{3})$/.exec(outcome.reason);
  if (!m) return false;
  const code = Number(m[1]);
  return code >= 400 && code < 500 && code !== 408 && code !== 429;
}

export interface FlushResult { saved: number; waiting: number; failed: number }

/** Attempts every job that is due. Safe to call repeatedly; it never throws. */
export function flushAttachments(store: JobStore, deps: SyncDeps, now = Date.now()): Promise<FlushResult> {
  return serial(async () => {
    try {
      const jobs = await store.list();
      for (const job of jobs) {
        if (job.status === 'saved' && job.savedAt !== null && now - job.savedAt > KEEP_SAVED_MS) await store.remove(job.key);
      }
      for (const job of await store.list()) {
        if (job.status !== 'pending' || job.nextAttemptAt > now) continue;
        const outcome = await attachOriginalDocument(job.input, deps).catch((): AttachOutcome => ({ status: 'failed', reason: 'unexpected' }));
        if (outcome.status === 'attached') {
          await store.put({ ...job, status: 'saved', savedAt: now, lastError: null });
        } else if (isPermanent(outcome)) {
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
    return summarize(store);
  });
}

async function summarize(store: JobStore): Promise<FlushResult> {
  const jobs = await store.list().catch(() => [] as AttachJob[]);
  return {
    saved: jobs.filter(j => j.status === 'saved').length,
    waiting: jobs.filter(j => j.status === 'pending').length,
    failed: jobs.filter(j => j.status === 'failed').length,
  };
}

/** Failed jobs become due again, with their attempts reset. The parent asked for this. */
export async function retryFailedAttachments(store: JobStore, now = Date.now()): Promise<void> {
  for (const job of await store.list()) {
    if (job.status === 'failed') await store.put({ ...job, status: 'pending', attempts: 0, nextAttemptAt: now, lastError: null });
  }
}

/** Queue, then try now. Never awaited by the analyzer, never throws. */
export async function queueAttachment(input: AttachInput, fetcher: SyncDeps['apiFetch']): Promise<void> {
  const store = await defaultJobStore();
  const deps: SyncDeps = { apiFetch: fetcher, storage: browserSyncStorage };
  await enqueueAttachment(store, input);
  await flushAttachments(store, deps);
}

/** Fire-and-forget entry point for the analyzer. Replaces the in-memory attempt that could be lost. */
export function attachOriginalToWorkspace(input: AttachInput, fetcher: SyncDeps['apiFetch']): void {
  void queueAttachment(input, fetcher).catch(() => undefined);
}
