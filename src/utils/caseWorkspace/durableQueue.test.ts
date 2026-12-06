import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  analysisJobKeyFor, backoffMs, enqueueAnalysis, enqueueAttachment, flushQueue, jobKeyFor, MAX_ATTEMPTS, memoryJobStore,
  discardLegacySyncQueue, inspectLegacySyncQueue, migrateLegacySyncQueue, enqueueReport, recordUnsavedAnalysis, retryFailedJobs, setQueueOwnerProvider, syncAnalysisToWorkspace, withMemoryFallback, type AttachJob, type JobStore,
} from "./durableQueue";
import { LEGACY_SYNC_QUEUE_KEY, type SyncDeps, type SyncStorage } from "./syncClient";

const INPUT = { filename: "Synthetic affidavit.txt", mimeType: "text/plain", originalContent: "The applicant states the parent missed visits.", extractedText: "[Page 1]\nThe applicant states the parent missed visits." };
const T0 = 1_000_000_000_000;
const PAYLOAD = { analysisId: "basic-1", mode: "basic" as const, documentId: "doc-1", items: [{ id: "p1" }] };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A fake server: case lookup succeeds; document uploads and analysis syncs answer with the given responders. */
function fakeApi(respond: () => Response | Promise<Response>, syncRespond: () => Response | Promise<Response> = () => json({ inserted: 1, duplicates: 0, conflicts: 0 }), reportRespond: () => Response | Promise<Response> = () => json({ saved: true, alreadySaved: false })) {
  const uploads: string[] = [];
  const syncs: string[] = [];
  const reports: string[] = [];
  const apiFetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/review-matters") return json({ items: [{ id: "case-1" }] });
    if (url.endsWith("/documents") && init?.method === "POST") {
      uploads.push(String(init.body));
      return respond();
    }
    if (url.endsWith("/analysis-sync") && init?.method === "POST") {
      syncs.push(JSON.parse(String(init.body)).analysisId);
      return syncRespond();
    }
    if (url.endsWith("/analysis-reports") && init?.method === "POST") {
      reports.push(url);
      return reportRespond();
    }
    throw new Error("unexpected " + url);
  });
  return { apiFetch: apiFetch as unknown as SyncDeps["apiFetch"], uploads, syncs, reports, calls: apiFetch };
}
const ok = () => json({ document: { id: "doc-1" }, duplicate: false }, 201);
const fail = (status: number) => () => new Response("{}", { status });
const memStorage = (initial: Record<string, string> = {}): SyncStorage & { data: Record<string, string> } => {
  const data = { ...initial };
  return { data, get: k => (k in data ? data[k] : null), set: (k, v) => { data[k] = v; }, remove: k => { delete data[k]; } };
};
const deps = (apiFetch: SyncDeps["apiFetch"], storage: SyncStorage = memStorage()): SyncDeps => ({ apiFetch, storage });

const OWNER = "uid-a";
beforeEach(() => { setQueueOwnerProvider(() => OWNER); });

describe("durable attachment queue", () => {
  it("gives the same key for the same file and content, and a different key for a different filename", () => {
    expect(jobKeyFor(INPUT)).toBe(jobKeyFor({ ...INPUT }));
    expect(jobKeyFor(INPUT)).not.toBe(jobKeyFor({ ...INPUT, filename: "Other.txt" }));
  });

  it("queues one job for the same document however many times it is queued", async () => {
    const store = memoryJobStore();
    await enqueueAttachment(store, INPUT, T0);
    await enqueueAttachment(store, INPUT, T0);
    expect(await store.list()).toHaveLength(1);
  });

  it("saves a document once, and never queues it again after it is saved", async () => {
    const store = memoryJobStore();
    const api = fakeApi(ok);
    await enqueueAttachment(store, INPUT, T0);
    expect(await flushQueue(store, deps(api.apiFetch), T0)).toEqual({ saved: 1, waiting: 0, failed: 0, persistence: "memory" });
    const again = await enqueueAttachment(store, INPUT, T0 + 1);
    expect(again.status).toBe("saved");
    await flushQueue(store, deps(api.apiFetch), T0 + 2);
    expect(api.uploads).toHaveLength(1);
  });

  it("keeps a network failure waiting, and does not retry it before the backoff time", async () => {
    const store = memoryJobStore();
    const api = fakeApi(() => { throw new TypeError("network down"); });
    await enqueueAttachment(store, INPUT, T0);
    await flushQueue(store, deps(api.apiFetch), T0);
    const [job] = await store.list();
    expect(job).toMatchObject({ status: "pending", attempts: 1, lastError: "unexpected" });
    expect(job.nextAttemptAt).toBe(T0 + backoffMs(1));
    const before = api.uploads.length;
    await flushQueue(store, deps(api.apiFetch), T0 + 1000);
    expect(api.uploads.length).toBe(before);
  });

  it("recovers after an interruption: the job written before a restart is sent by the next flush", async () => {
    const store = memoryJobStore();
    await enqueueAttachment(store, INPUT, T0);
    const api = fakeApi(ok);
    expect(await flushQueue(store, deps(api.apiFetch), T0 + 5)).toEqual({ saved: 1, waiting: 0, failed: 0, persistence: "memory" });
  });

  it("retries a server error with backoff, then stops and reports failure after the limit", async () => {
    const store = memoryJobStore();
    const api = fakeApi(fail(503));
    await enqueueAttachment(store, INPUT, T0);
    let now = T0;
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      await flushQueue(store, deps(api.apiFetch), now);
      now += 60 * 60_000 + 1;
    }
    const [job] = await store.list();
    expect(job).toMatchObject({ status: "failed", attempts: MAX_ATTEMPTS, lastError: "http-503" });
    expect(api.uploads).toHaveLength(MAX_ATTEMPTS);
  });

  it("does not retry a refusal such as a 413 automatically, and shows it as failed", async () => {
    const store = memoryJobStore();
    const api = fakeApi(fail(413));
    await enqueueAttachment(store, INPUT, T0);
    expect(await flushQueue(store, deps(api.apiFetch), T0)).toEqual({ saved: 0, waiting: 0, failed: 1, persistence: "memory" });
    await flushQueue(store, deps(api.apiFetch), T0 + 10 * 60 * 60_000);
    expect(api.uploads).toHaveLength(1);
  });

  it("lets the parent retry a failed job, which then becomes due at once", async () => {
    const store = memoryJobStore();
    const failing = fakeApi(fail(413));
    await enqueueAttachment(store, INPUT, T0);
    await flushQueue(store, deps(failing.apiFetch), T0);
    await retryFailedJobs(store, T0 + 1);
    const healthy = fakeApi(ok);
    expect(await flushQueue(store, deps(healthy.apiFetch), T0 + 1)).toEqual({ saved: 1, waiting: 0, failed: 0, persistence: "memory" });
  });

  it("does not upload the same job twice when two flushes run at the same time", async () => {
    const store = memoryJobStore();
    const api = fakeApi(async () => { await new Promise(r => setTimeout(r, 5)); return ok(); });
    await enqueueAttachment(store, INPUT, T0);
    await Promise.all([flushQueue(store, deps(api.apiFetch), T0), flushQueue(store, deps(api.apiFetch), T0)]);
    expect(api.uploads).toHaveLength(1);
  });

  it("when the save succeeds but the local record cannot be written, the job is sent again and the server recognises the duplicate", async () => {
    const inner = memoryJobStore();
    let failNextPut = true;
    const flaky: JobStore = {
      persistence: "memory",
      list: () => inner.list(),
      remove: key => inner.remove(key),
      put: async (job: AttachJob) => {
        if (failNextPut && job.status === "saved") { failNextPut = false; throw new Error("quota"); }
        return inner.put(job);
      },
    };
    await enqueueAttachment(flaky, INPUT, T0);
    const api = fakeApi(ok);
    await flushQueue(flaky, deps(api.apiFetch), T0);
    expect((await flaky.list())[0].status).toBe("pending");
    await flushQueue(flaky, deps(api.apiFetch), T0 + 1);
    expect((await flaky.list())[0].status).toBe("saved");
    expect(api.uploads).toHaveLength(2);
  });

  it("never throws when storage fails, and reports what it can", async () => {
    const broken: JobStore = {
      persistence: "memory",
      list: async () => { throw new Error("storage gone"); },
      put: async () => { throw new Error("storage gone"); },
      remove: async () => { throw new Error("storage gone"); },
    };
    const api = fakeApi(ok);
    await expect(flushQueue(broken, deps(api.apiFetch), T0)).resolves.toEqual({ saved: 0, waiting: 0, failed: 0, persistence: "memory" });
  });
});

describe("durable analysis-sync queue", () => {
  it("keys each analysis by its id and document, so the same analysis is queued once", async () => {
    expect(analysisJobKeyFor(PAYLOAD)).toBe("an-basic-1-doc-1");
    const store = memoryJobStore();
    await enqueueAnalysis(store, PAYLOAD, T0);
    await enqueueAnalysis(store, PAYLOAD, T0);
    expect(await store.list()).toHaveLength(1);
  });

  it("holds more than 20 pending analyses and drops none of them", async () => {
    const store = memoryJobStore();
    for (let i = 0; i < 25; i++) await enqueueAnalysis(store, { ...PAYLOAD, analysisId: `basic-${i}` }, T0);
    expect(await store.list()).toHaveLength(25);
    const api = fakeApi(ok, fail(503));
    expect(await flushQueue(store, deps(api.apiFetch), T0)).toEqual({ saved: 0, waiting: 25, failed: 0, persistence: "memory" });
    expect((await store.list()).every(j => j.status === "pending")).toBe(true);
  });

  it("saves an analysis once and never sends it again, even if it is queued again", async () => {
    const store = memoryJobStore();
    const api = fakeApi(ok);
    await enqueueAnalysis(store, PAYLOAD, T0);
    await flushQueue(store, deps(api.apiFetch), T0);
    await enqueueAnalysis(store, PAYLOAD, T0 + 1);
    await flushQueue(store, deps(api.apiFetch), T0 + 2);
    expect(api.syncs).toEqual(["basic-1"]);
  });

  it("keeps a failed analysis and sends it on the next flush after the backoff", async () => {
    const store = memoryJobStore();
    const flaky = fakeApi(ok, fail(503));
    await enqueueAnalysis(store, PAYLOAD, T0);
    expect(await flushQueue(store, deps(flaky.apiFetch), T0)).toEqual({ saved: 0, waiting: 1, failed: 0, persistence: "memory" });
    const healthy = fakeApi(ok);
    expect(await flushQueue(store, deps(healthy.apiFetch), T0 + backoffMs(1))).toEqual({ saved: 1, waiting: 0, failed: 0, persistence: "memory" });
    expect(healthy.syncs).toEqual(["basic-1"]);
  });

  it("shows a refused analysis as failed rather than dropping it, and the parent can retry it", async () => {
    const store = memoryJobStore();
    const refused = fakeApi(ok, fail(400));
    await enqueueAnalysis(store, PAYLOAD, T0);
    expect(await flushQueue(store, deps(refused.apiFetch), T0)).toEqual({ saved: 0, waiting: 0, failed: 1, persistence: "memory" });
    expect((await store.list())[0]).toMatchObject({ status: "failed", lastError: "http-400" });
    await retryFailedJobs(store, T0 + 1);
    const healthy = fakeApi(ok);
    expect(await flushQueue(store, deps(healthy.apiFetch), T0 + 1)).toEqual({ saved: 1, waiting: 0, failed: 0, persistence: "memory" });
  });

  it("sends queued analyses in the order they were queued", async () => {
    const store = memoryJobStore();
    for (const id of ["first", "second", "third"]) await enqueueAnalysis(store, { ...PAYLOAD, analysisId: id }, T0);
    const api = fakeApi(ok);
    await flushQueue(store, deps(api.apiFetch), T0);
    expect(api.syncs).toEqual(["first", "second", "third"]);
  });

  it("does not move legacy entries into an account, since their owner is unknown; the old key is kept", async () => {
    const store = memoryJobStore();
    const storage = memStorage({ [LEGACY_SYNC_QUEUE_KEY]: JSON.stringify([{ caseId: "case-1", payload: PAYLOAD }]) });
    expect(await migrateLegacySyncQueue(store, storage, T0)).toBe(0);
    expect(await store.list()).toHaveLength(0);
    expect(storage.data[LEGACY_SYNC_QUEUE_KEY]).toBeDefined();
  });

  it("keeps an unreadable legacy queue untouched rather than dropping it", async () => {
    const store = memoryJobStore();
    const storage = memStorage({ [LEGACY_SYNC_QUEUE_KEY]: "{not json" });
    expect(await migrateLegacySyncQueue(store, storage, T0)).toBe(0);
    expect(storage.data[LEGACY_SYNC_QUEUE_KEY]).toBe("{not json");
  });

  it("keeps the legacy key when the durable store refuses a write, so the next run can move it", async () => {
    const inner = memoryJobStore();
    const refusing: JobStore = { ...inner, persistence: "memory", put: async () => { throw new Error("quota"); } };
    const storage = memStorage({ [LEGACY_SYNC_QUEUE_KEY]: JSON.stringify([{ caseId: "case-1", payload: PAYLOAD }]) });
    await migrateLegacySyncQueue(refusing, storage, T0);
    expect(storage.data[LEGACY_SYNC_QUEUE_KEY]).toBeDefined();
  });

  it("the page-level entry point queues the analysis in the durable store before any request, and sends it", async () => {
    const api = fakeApi(ok);
    const report = { summary: "Synthetic" };
    syncAnalysisToWorkspace({ mode: "basic", report, text: "Synthetic affidavit text, short." }, api.apiFetch);
    await new Promise(r => setTimeout(r, 50));
    expect(api.syncs).toHaveLength(1);
  });
});

describe("durable queue isolation and safeguards", () => {
  const documentCalls = (api: ReturnType<typeof fakeApi>) =>
    api.calls.mock.calls.map(c => String(c[0])).filter(u => u.endsWith("/documents"));

  it("never sends a job queued by another account; it waits untouched for its own account", async () => {
    const store = memoryJobStore();
    await enqueueAttachment(store, INPUT, T0, "case-1");
    setQueueOwnerProvider(() => "uid-b");
    const api = fakeApi(ok);
    expect(await flushQueue(store, deps(api.apiFetch), T0 + 1)).toMatchObject({ saved: 0, waiting: 0, failed: 0 });
    expect(api.uploads).toHaveLength(0);
    expect(await store.list()).toHaveLength(1);
    setQueueOwnerProvider(() => OWNER);
    expect(await flushQueue(store, deps(api.apiFetch), T0 + 2)).toMatchObject({ saved: 1 });
    expect(api.uploads).toHaveLength(1);
  });

  it("sends to the case selected when the job was queued, even if the selection has since changed", async () => {
    const store = memoryJobStore();
    await enqueueAttachment(store, INPUT, T0, "case-1");
    const api = fakeApi(ok);
    const storage = memStorage({ OPA_SELECTED_CASE_ID: "case-2" });
    await flushQueue(store, deps(api.apiFetch, storage), T0);
    expect(documentCalls(api)).toEqual(["/api/workspace/cases/case-1/documents"]);
  });

  it("a pending analysis queued again after the selection changed still goes to the case it was first bound to", async () => {
    const store = memoryJobStore();
    await enqueueAnalysis(store, PAYLOAD, T0, "case-1");
    // The same analysis completes again while the first sync is still waiting, after the parent selected another case.
    await enqueueAnalysis(store, PAYLOAD, T0 + 1, "case-2");
    const api = fakeApi(ok);
    await flushQueue(store, deps(api.apiFetch), T0 + 2);
    const syncUrls = api.calls.mock.calls.map(c => String(c[0])).filter(u => u.endsWith("/analysis-sync"));
    expect(syncUrls).toEqual(["/api/workspace/cases/case-1/analysis-sync"]);
  });

  it("an analysis with no readable text is kept as a failed item the parent can see, and nothing is sent for it", async () => {
    const store = memoryJobStore();
    const report = { summary: "Synthetic report kept in this browser" };
    await recordUnsavedAnalysis(store, { mode: "basic", report, reason: "no-extracted-text" }, T0, "case-1");
    const api = fakeApi(ok);
    expect(await flushQueue(store, deps(api.apiFetch), T0 + 1)).toMatchObject({ saved: 0, waiting: 0, failed: 1 });
    expect(api.calls).not.toHaveBeenCalled();
    const [job] = await store.list();
    expect(job).toMatchObject({ status: "failed", lastError: "no-extracted-text", input: null });
  });

  it("the parent's retry does not resend a skipped analysis, because there is nothing to send", async () => {
    const store = memoryJobStore();
    await recordUnsavedAnalysis(store, { mode: "basic", report: { summary: "x" }, reason: "text-not-extracted" }, T0, "case-1");
    await retryFailedJobs(store, T0);
    const api = fakeApi(ok);
    expect(await flushQueue(store, deps(api.apiFetch), T0 + 1)).toMatchObject({ failed: 1, waiting: 0 });
    expect(api.calls).not.toHaveBeenCalled();
  });

  it("a skipped analysis is recorded for the signed-in account only", async () => {
    const store = memoryJobStore();
    await recordUnsavedAnalysis(store, { mode: "basic", report: { summary: "x" }, reason: "no-extracted-text" }, T0, "case-1");
    setQueueOwnerProvider(() => "uid-b");
    expect(await flushQueue(store, deps(fakeApi(ok).apiFetch), T0 + 1)).toMatchObject({ saved: 0, failed: 0, waiting: 0 });
    setQueueOwnerProvider(() => OWNER);
    expect(await flushQueue(store, deps(fakeApi(ok).apiFetch), T0 + 2)).toMatchObject({ failed: 1 });
  });

  it("a full report is sent once to the case it was queued for, and a saved report is never sent again", async () => {
    const store = memoryJobStore();
    const payload = { analysisId: "basic-1", mode: "basic" as const, documentId: "doc-1", report: { summary: "Synthetic" } };
    await enqueueReport(store, payload, T0, "case-1");
    const api = fakeApi(ok);
    expect(await flushQueue(store, deps(api.apiFetch), T0 + 1)).toMatchObject({ saved: 1, failed: 0, waiting: 0 });
    expect(api.reports).toEqual(["/api/workspace/cases/case-1/analysis-reports"]);
    await enqueueReport(store, payload, T0 + 2, "case-2");
    await flushQueue(store, deps(api.apiFetch), T0 + 3);
    expect(api.reports).toHaveLength(1);
  });

  it("a refused report is shown as failed rather than dropped, and is not retried automatically", async () => {
    const store = memoryJobStore();
    await enqueueReport(store, { analysisId: "deep-2", mode: "deep", documentId: "doc-2", report: { summary: "Synthetic" } }, T0, "case-1");
    const api = fakeApi(ok, undefined, () => new Response("{}", { status: 413 }));
    expect(await flushQueue(store, deps(api.apiFetch), T0 + 1)).toMatchObject({ saved: 0, failed: 1 });
    expect(await flushQueue(store, deps(api.apiFetch), T0 + 999_999_999)).toMatchObject({ failed: 1 });
    expect(api.reports).toHaveLength(1);
  });

  it("does not move a bound job to another case when its case is gone; the failure is shown", async () => {
    const store = memoryJobStore();
    await enqueueAnalysis(store, PAYLOAD, T0, "case-gone");
    const api = fakeApi(ok, fail(404));
    expect(await flushQueue(store, deps(api.apiFetch), T0)).toMatchObject({ saved: 0, failed: 1 });
    expect(api.syncs).toEqual(["basic-1"]);
    expect(api.calls.mock.calls.map(c => String(c[0])).filter(u => u === "/api/review-matters")).toHaveLength(0);
  });

  it("removes the document bytes once a job is saved; only the record that prevents a repeat remains", async () => {
    const store = memoryJobStore();
    const api = fakeApi(ok);
    await enqueueAttachment(store, INPUT, T0, "case-1");
    await flushQueue(store, deps(api.apiFetch), T0);
    const [job] = await store.list();
    expect(job.status).toBe("saved");
    expect(job.input).toBeNull();
    expect(JSON.stringify(job)).not.toContain("missed visits");
  });

  it("two accounts that queue the same document keep separate jobs", async () => {
    const store = memoryJobStore();
    await enqueueAttachment(store, INPUT, T0, "case-1");
    setQueueOwnerProvider(() => "uid-b");
    await enqueueAttachment(store, INPUT, T0, "case-9");
    expect(await store.list()).toHaveLength(2);
    expect(new Set((await store.list()).map(j => j.owner))).toEqual(new Set([OWNER, "uid-b"]));
  });

  it("refuses to queue when no account is signed in, rather than queuing an unowned document", async () => {
    setQueueOwnerProvider(() => null);
    const store = memoryJobStore();
    await expect(enqueueAttachment(store, INPUT, T0, "case-1")).rejects.toThrow("no-owner");
    expect(await store.list()).toHaveLength(0);
  });

  it("keeps a job in memory when the durable store refuses the write (storage full), and reports it", async () => {
    const refusing: JobStore = {
      persistence: "durable",
      list: async () => [],
      put: async () => { throw new Error("QuotaExceededError"); },
      remove: async () => undefined,
    };
    const store = withMemoryFallback(refusing);
    await enqueueAttachment(store, INPUT, T0, "case-1");
    expect(store.persistence).toBe("memory");
    const api = fakeApi(ok);
    expect(await flushQueue(store, deps(api.apiFetch), T0)).toMatchObject({ saved: 1, persistence: "memory" });
    expect(api.uploads).toHaveLength(1);
  });
});

describe("legacy unowned localStorage queue", () => {
  function memoryStorage(initial: Record<string, string> = {}): SyncStorage & { data: Record<string, string> } {
    const data = { ...initial };
    return {
      data,
      get: (key: string) => (key in data ? data[key] : null),
      set: (key: string, value: string) => { data[key] = value; },
      remove: (key: string) => { delete data[key]; },
    };
  }

  it("reports what is left without changing it", () => {
    const storage = memoryStorage({ [LEGACY_SYNC_QUEUE_KEY]: JSON.stringify([{ a: 1 }, { b: 2 }]) });
    expect(inspectLegacySyncQueue(storage)).toEqual({ present: true, entries: 2 });
    expect(storage.data[LEGACY_SYNC_QUEUE_KEY]).toBe(JSON.stringify([{ a: 1 }, { b: 2 }]));
  });

  it("says nothing is there when the old key is absent", () => {
    expect(inspectLegacySyncQueue(memoryStorage())).toEqual({ present: false, entries: null });
  });

  it("still reports an unreadable value, so the person can remove it", () => {
    expect(inspectLegacySyncQueue(memoryStorage({ [LEGACY_SYNC_QUEUE_KEY]: "{not json" }))).toEqual({ present: true, entries: null });
  });

  it("is removed only on request, and removing it never sends anything", async () => {
    const storage = memoryStorage({ [LEGACY_SYNC_QUEUE_KEY]: JSON.stringify([{ owner: "someone-else" }]) });
    const api = fakeApi(() => json({ document: { id: "d" } }, 201));
    expect(api.calls).not.toHaveBeenCalled();
    expect(discardLegacySyncQueue(storage)).toBe(true);
    expect(storage.data[LEGACY_SYNC_QUEUE_KEY]).toBeUndefined();
    expect(api.calls).not.toHaveBeenCalled();
  });

  it("is never moved into the signed-in account, even when the key is present", async () => {
    const storage = memoryStorage({ [LEGACY_SYNC_QUEUE_KEY]: JSON.stringify([{ analysisId: "old-1" }]) });
    const store = memoryJobStore();
    expect(await migrateLegacySyncQueue(store, storage, T0)).toBe(0);
    expect(await store.list()).toHaveLength(0);
    expect(storage.data[LEGACY_SYNC_QUEUE_KEY]).toBeDefined();
  });
});
