import { describe, expect, it, vi } from "vitest";
import {
  backoffMs, enqueueAttachment, flushAttachments, jobKeyFor, MAX_ATTEMPTS, memoryJobStore, retryFailedAttachments,
  type AttachJob, type JobStore,
} from "./durableQueue";
import type { SyncDeps } from "./syncClient";

const INPUT = { filename: "Synthetic affidavit.txt", mimeType: "text/plain", originalContent: "The applicant states the parent missed visits.", extractedText: "[Page 1]\nThe applicant states the parent missed visits." };
const T0 = 1_000_000_000_000;

/** A fake server: case lookup succeeds; the document upload answers with `respond`. */
function fakeApi(respond: () => Response | Promise<Response>) {
  const uploads: string[] = [];
  const apiFetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/review-matters") return new Response(JSON.stringify({ items: [{ id: "case-1" }] }), { status: 200 });
    if (url.endsWith("/documents") && init?.method === "POST") {
      uploads.push(String(init.body));
      return respond();
    }
    throw new Error("unexpected " + url);
  });
  return { apiFetch: apiFetch as unknown as SyncDeps["apiFetch"], uploads, calls: apiFetch };
}
const ok = () => new Response(JSON.stringify({ document: { id: "doc-1" }, duplicate: false }), { status: 201 });
const fail = (status: number) => () => new Response("{}", { status });
const deps = (apiFetch: SyncDeps["apiFetch"]): SyncDeps => ({ apiFetch, storage: { get: () => null, set: () => undefined, remove: () => undefined } });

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
    expect(await flushAttachments(store, deps(api.apiFetch), T0)).toEqual({ saved: 1, waiting: 0, failed: 0 });
    const again = await enqueueAttachment(store, INPUT, T0 + 1);
    expect(again.status).toBe("saved");
    await flushAttachments(store, deps(api.apiFetch), T0 + 2);
    expect(api.uploads).toHaveLength(1);
  });

  it("keeps a network failure waiting, and does not retry it before the backoff time", async () => {
    const store = memoryJobStore();
    const api = fakeApi(() => { throw new TypeError("network down"); });
    await enqueueAttachment(store, INPUT, T0);
    await flushAttachments(store, deps(api.apiFetch), T0);
    const [job] = await store.list();
    expect(job).toMatchObject({ status: "pending", attempts: 1, lastError: "unexpected" });
    expect(job.nextAttemptAt).toBe(T0 + backoffMs(1));
    const before = api.uploads.length;
    await flushAttachments(store, deps(api.apiFetch), T0 + 1000);
    expect(api.uploads.length).toBe(before);
  });

  it("recovers after an interruption: the job written before a restart is sent by the next flush", async () => {
    const store = memoryJobStore();
    await enqueueAttachment(store, INPUT, T0);
    // The page closes before any flush. A new page opens with the same storage.
    const api = fakeApi(ok);
    expect(await flushAttachments(store, deps(api.apiFetch), T0 + 5)).toEqual({ saved: 1, waiting: 0, failed: 0 });
  });

  it("retries a server error with backoff, then stops and reports failure after the limit", async () => {
    const store = memoryJobStore();
    const api = fakeApi(fail(503));
    await enqueueAttachment(store, INPUT, T0);
    let now = T0;
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      await flushAttachments(store, deps(api.apiFetch), now);
      now += 60 * 60_000 + 1;
    }
    const [job] = await store.list();
    expect(job).toMatchObject({ status: "failed", attempts: MAX_ATTEMPTS, lastError: "http-503" });
    expect(api.uploads).toHaveLength(MAX_ATTEMPTS);
  });

  it("does not retry a refusal such as a 400 or a 413 automatically, and shows it as failed", async () => {
    const store = memoryJobStore();
    const api = fakeApi(fail(413));
    await enqueueAttachment(store, INPUT, T0);
    expect(await flushAttachments(store, deps(api.apiFetch), T0)).toEqual({ saved: 0, waiting: 0, failed: 1 });
    await flushAttachments(store, deps(api.apiFetch), T0 + 10 * 60 * 60_000);
    expect(api.uploads).toHaveLength(1);
  });

  it("lets the parent retry a failed job, which then becomes due at once", async () => {
    const store = memoryJobStore();
    const failing = fakeApi(fail(413));
    await enqueueAttachment(store, INPUT, T0);
    await flushAttachments(store, deps(failing.apiFetch), T0);
    await retryFailedAttachments(store, T0 + 1);
    const healthy = fakeApi(ok);
    expect(await flushAttachments(store, deps(healthy.apiFetch), T0 + 1)).toEqual({ saved: 1, waiting: 0, failed: 0 });
  });

  it("does not upload the same job twice when two flushes run at the same time", async () => {
    const store = memoryJobStore();
    const api = fakeApi(async () => { await new Promise(r => setTimeout(r, 5)); return ok(); });
    await enqueueAttachment(store, INPUT, T0);
    await Promise.all([flushAttachments(store, deps(api.apiFetch), T0), flushAttachments(store, deps(api.apiFetch), T0)]);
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
    await flushAttachments(flaky, deps(api.apiFetch), T0);
    expect((await flaky.list())[0].status).toBe("pending");
    await flushAttachments(flaky, deps(api.apiFetch), T0 + 1);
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
    await expect(flushAttachments(broken, deps(api.apiFetch), T0)).resolves.toEqual({ saved: 0, waiting: 0, failed: 0 });
  });
});
