// @vitest-environment jsdom
// Regression for the 2026-11-28 incident (req_1795899695912_wbtt59h9gu): the page stopped issuing status reads at
// 21:07:01 while the job kept running, and the server recorded a terminal failure at 21:30:08 that the page never read.
// A page that resumes (tab unfrozen, device woken, connection back) must read the server state at once, and must not
// replace a terminal answer with RECOVERY_TIMEOUT just because its own wait window elapsed while it was not running.
// Mocked network and clock only; synthetic data.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./firebase", () => ({ auth: { currentUser: null } }));
const { pollAnalysisJob } = await import("./api");

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const FAILED = {
  status: "failed",
  error: { code: "ANALYZER_RETRIES_EXHAUSTED", message: "The analysis could not be completed.", retryable: false, statusCode: 503 },
};

describe("job polling after the page resumes", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-28T21:01:38Z")); });
  afterEach(() => { vi.useRealTimers(); });

  it("reports the server's terminal failure, not RECOVERY_TIMEOUT, when the wait window passed while the page was frozen", async () => {
    let serverFailed = false;
    const fetcher = vi.fn(async () => (serverFailed ? json(200, FAILED) : json(200, { status: "running", percent: 35, currentStage: "reviewing_evidence" })));
    let settled: any = undefined;
    pollAnalysisJob("req_1795899695912_wbtt59h9gu", { fetcher: fetcher as any }).then((v) => { settled = v; }, (e) => { settled = e; });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(settled).toBeUndefined();
    // Frozen overnight: the wall clock jumps, no timer ran, and the server failed the job in the meantime.
    serverFailed = true;
    vi.setSystemTime(Date.now() + 10 * 60 * 60_000);
    for (let i = 0; i < 20 && settled === undefined; i++) await vi.advanceTimersByTimeAsync(1_000);
    expect(settled).toEqual({ status: "failed", error: FAILED.error });
  });

  it("still ends with RECOVERY_TIMEOUT after the window when the final read finds the job running", async () => {
    const fetcher = vi.fn(async () => json(200, { status: "running", percent: 35 }));
    let settled: any = undefined;
    pollAnalysisJob("req_1795899695912_wbtt59h9gu", { fetcher: fetcher as any }).then((v) => { settled = v; }, (e) => { settled = e; });
    await vi.advanceTimersByTimeAsync(60_000);
    vi.setSystemTime(Date.now() + 10 * 60 * 60_000);
    const callsBefore = fetcher.mock.calls.length;
    for (let i = 0; i < 20 && settled === undefined; i++) await vi.advanceTimersByTimeAsync(1_000);
    expect(settled?.code).toBe("RECOVERY_TIMEOUT");
    expect(fetcher.mock.calls.length).toBe(callsBefore + 1);
  });

  it("reads the status immediately when the page becomes visible or comes back online, instead of waiting out a backoff", async () => {
    for (const fire of [
      () => document.dispatchEvent(new Event("visibilitychange")),
      () => window.dispatchEvent(new Event("online")),
      () => window.dispatchEvent(new Event("pageshow")),
    ]) {
      let serverFailed = false;
      // 404 answers back off to 15 s between reads.
      const fetcher = vi.fn(async () => (serverFailed ? json(200, FAILED) : new Response(null, { status: 404 })));
      let settled: any = undefined;
      pollAnalysisJob("req_1795899695912_wbtt59h9gu", { fetcher: fetcher as any }).then((v) => { settled = v; }, (e) => { settled = e; });
      await vi.advanceTimersByTimeAsync(60_000);
      serverFailed = true;
      fire();
      await vi.advanceTimersByTimeAsync(50);
      expect(settled).toEqual({ status: "failed", error: FAILED.error });
    }
  });

  it("does not leave resume listeners behind once polling ends", async () => {
    const removeDoc = vi.spyOn(document, "removeEventListener");
    const removeWin = vi.spyOn(window, "removeEventListener");
    const addDoc = vi.spyOn(document, "addEventListener");
    const addWin = vi.spyOn(window, "addEventListener");
    const fetcher = vi.fn(async () => json(200, FAILED));
    await pollAnalysisJob("req_1795899695912_wbtt59h9gu", { fetcher: fetcher as any });
    const added = addDoc.mock.calls.length + addWin.mock.calls.length;
    const removed = removeDoc.mock.calls.length + removeWin.mock.calls.length;
    expect(removed).toBe(added);
  });
});
