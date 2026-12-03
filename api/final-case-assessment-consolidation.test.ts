/**
 * The public earlier-assessment route no longer creates or generates anything. Writes answer 410 before any
 * lookup, credit or model call; reads still reach the existing read path. Synthetic requests, no network.
 */
import { describe, expect, it, vi } from "vitest";
import { onRequest } from "../functions/api/final-case-assessment";

const env = { ANALYZER_ENABLED: "true" } as any;

describe("earlier assessment route after consolidation", () => {
  it("answers POST (create matter, upload source, generate) with 410 and touches nothing", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const res = await onRequest({
      request: new Request("https://navigator.test/api/final-case-assessment?matterId=11111111-1111-4111-8111-111111111111&action=source", {
        method: "POST", headers: { "X-PS-Session": "22222222-2222-4222-8222-222222222222" }, body: "{}",
      }),
      env,
    });
    expect(res.status).toBe(410);
    const body = await res.json();
    expect(body.code).toBe("ASSESSMENT_MOVED_TO_WORKSPACE");
    expect(body.error).toContain("Nothing was charged");
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it("does not mark reads as moved: GET still goes to the existing read path, which needs a signed-in user", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const res = await onRequest({
      request: new Request("https://navigator.test/api/final-case-assessment?matterId=11111111-1111-4111-8111-111111111111"),
      env,
    });
    expect(res.status).not.toBe(410);
    expect(res.status).toBeGreaterThanOrEqual(401);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});
