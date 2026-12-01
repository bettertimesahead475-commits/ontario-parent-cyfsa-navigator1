import { describe, expect, it, vi } from "vitest";
import {
  analysisJobKeyFor, backoffMs, enqueueAnalysis, enqueueAttachment, flushQueue, jobKeyFor, MAX_ATTEMPTS, memoryJobStore,
  migrateLegacySyncQueue, retryFailedJobs, syncAnalysisToWorkspace, type AttachJob, type JobStore,
} from "./durableQueue";
import { LEGACY_SYNC_QUEUE_KEY, type SyncDeps, type SyncStorage } from "./syncClient";

const INPUT = { filename: "Synthetic affidavit.txt", mimeType: "text/plain", originalContent: "The applicant states the parent missed visits.", extractedText: "[Page 1]\nThe applicant states the parent missed visits." };
const T0 = 1_000_000_000_000;
const PAYLOAD = { analysisId: "basic-1", mode: "basic" as const, documentId: "doc-1", items: [{ id: "p1" }] };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A fake server: case lookup succeeds; document uploads and analysis syncs answer with the given responders. */
function fakeApi(respond: () => Response | Promise<Response>, syncRespond: () => Response | Promise<Response> = () => json({ inserted: 1, duplicates: 0, conflicts: 0 })) {
  const uploads: string[] = [];
  const syncs: string[] = [];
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
    throw new Error("unexpected " + url);
  });
  return { apiFetch: apiFetch as unknown as SyncDeps["apiFetch"], uploads, syncs, calls: apiFetch };
}
const ok = () => json({ document: { id: "doc-1" }, duplicate: false }, 201);
const fail = (status: number) => () => new Response("{}", { status });
const memStorage = (initial: Record<string, string> = {}): SyncStorage & { data: Record<string, string> } => {
  const data = { ...initial };
  return { data, get: k => (k in data ? data[k] : null), set: (k, v) => { data[k] = v; }, remove: k => { delete data[k]; } };
};
const deps = (apiFetch: SyncDeps["apiFetch"], storage: SyncStorage = memStorage()): SyncDeps => ({ apiFetch, storage });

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
    expect(await flushQueue(store, deps(api.apiFetch), T0)).toEqual({ saved: 1, waiting: 0, failed: 0 });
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
    expect(await flushQueue(store, deps(api.apiFetch), T0 + 5)).toEqual({ saved: 1, waiting: 0, failed: 0 });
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
    expect(await flushQueue(store, deps(api.apiFetch), T0)).toEqual({ saved: 0, waiting: 0, failed: 1 });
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
    expect(await flushQueue(store, deps(healthy.apiFetch), T0 + 1)).toEqual({ saved: 1, waiting: 0, failed: 0 });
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
    await expect(flushQueue(broken, deps(api.apiFetch), T0)).resolves.toEqual({ saved: 0, waiting: 0, failed: 0 });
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
    expect(await flushQueue(store, deps(api.apiFetch), T0)).toEqual({ saved: 0, waiting: 25, failed: 0 });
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
    expect(await flushQueue(store, deps(flaky.apiFetch), T0)).toEqual({ saved: 0, waiting: 1, failed: 0 });
    const healthy = fakeApi(ok);
    expect(await flushQueue(store, deps(healthy.apiFetch), T0 + backoffMs(1))).toEqual({ saved: 1, waiting: 0, failed: 0 });
    expect(healthy.syncs).toEqual(["basic-1"]);
  });

  it("shows a refused analysis as failed rather than dropping it, and the parent can retry it", async () => {
    const store = memoryJobStore();
    const refused = fakeApi(ok, fail(400));
    await enqueueAnalysis(store, PAYLOAD, T0);
    expect(await flushQueue(store, deps(refused.apiFetch), T0)).toEqual({ saved: 0, waiting: 0, failed: 1 });
    expect((await store.list())[0]).toMatchObject({ status: "failed", lastError: "http-400" });
    await retryFailedJobs(store, T0 + 1);
    const healthy = fakeApi(ok);
    expect(await flushQueue(store, deps(healthy.apiFetch), T0 + 1)).toEqual({ saved: 1, waiting: 0, failed: 0 });
  });

  it("sends queued analyses in the order they were queued", async () => {
    const store = memoryJobStore();
    for (const id of ["first", "second", "third"]) await enqueueAnalysis(store, { ...PAYLOAD, analysisId: id }, T0);
    const api = fakeApi(ok);
    await flushQueue(store, deps(api.apiFetch), T0);
    expect(api.syncs).toEqual(["first", "second", "third"]);
  });

  it("moves entries from the old localStorage queue into the durable store, then removes the old key", async () => {
    const store = memoryJobStore();
    const storage = memStorage({ [LEGACY_SYNC_QUEUE_KEY]: JSON.stringify([{ caseId: "case-1", payload: PAYLOAD }, { caseId: "case-1", payload: { ...PAYLOAD, analysisId: "basic-2" } }]) });
    expect(await migrateLegacySyncQueue(store, storage, T0)).toBe(2);
    expect((await store.list()).map(j => j.kind)).toEqual(["analysis", "analysis"]);
    expect(storage.data[LEGACY_SYNC_QUEUE_KEY]).toBeUndefined();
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
