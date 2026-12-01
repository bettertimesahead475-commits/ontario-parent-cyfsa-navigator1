// A completed analysis whose saved report cannot be loaded must not keep the browser spinning:
// after a bounded number of persistence failures the poller stops with a clear, retryable error.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./firebase", () => ({ auth: { currentUser: null } }));
const { pollAnalysisJob } = await import("./api");

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchMock = vi.fn(async () =>
    json(503, { error: "The saved report is temporarily unavailable.", code: "ANALYSIS_PERSISTENCE_FAILED", retryable: true })
  );
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("pollAnalysisJob persistence failures", () => {
  it("stops with a bounded, retryable error instead of polling until the full wait window", async () => {
    const started = Date.now();
    const outcome = await pollAnalysisJob("req_1_abc", {
      intervalMs: 1,
      maxWaitMs: 60_000,
      outageToleranceMs: 60_000,
      persistenceFailureLimit: 5,
      fetcher: fetchMock as any,
    }).then(
      (value) => ({ value }),
      (error) => ({ error })
    );
    expect(outcome).toMatchObject({ error: { code: "ANALYSIS_PERSISTENCE_FAILED", retryable: true } });
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(6);
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});
