// No provider spend: every test uses a simulated provider. Proves the controls the paid run depends on.
import { describe, expect, it, vi } from "vitest";
import type { GenerateFn } from "../../api/services/analyzerSections";
import { COMPLETE_ANALYSIS, VERIFICATION_RESULT, completeVerification, isVerificationRequest } from "../../api/analyzerTestFixtures";
import { assertAuthorized, runComparison } from "./harness";
import { AnalyzerError } from "../../api/services/analyzerErrors";
import { assertOutsideRepo, parseArgs } from "./run";

const DOC = "SYNTHETIC-DOC-MARKER " + "Page text. The worker stated the child was left alone on March 3, 2026, and no record supports this. ".repeat(150);

function simulated(output_tokens = 2000) {
  return vi.fn(async (params: any) => {
    const body = isVerificationRequest(params) ? completeVerification(VERIFICATION_RESULT as any, params) : COMPLETE_ANALYSIS;
    return { text: JSON.stringify(body), usage: { input_tokens: 5000, output_tokens }, model: "claude-opus-5", durationMs: 1, stopReason: "end_turn" };
  }) as unknown as GenerateFn & ReturnType<typeof vi.fn>;
}

describe("paid comparison harness (SIMULATED provider)", () => {
  it("runs each arm once, directly, and reports per-call usage, timings and text-free quality metrics", async () => {
    const generate = simulated();
    const r = await runComparison({ kind: "SIMULATED", arms: ["sectioned-standard", "sectioned-compact", "consolidated"], documentText: DOC, generate, model: "claude-opus-5", capUsd: 50 });
    expect(r.kind).toBe("SIMULATED");
    expect(r.arms.map((a) => a.status)).toEqual(["completed", "completed", "completed"]);
    expect(r.arms[0].calls).toBe(7); // six sections + verification
    expect(r.arms[2].calls).toBeLessThan(r.arms[0].calls);
    expect(r.calls.every((c) => c.inputTokens === 5000 && c.outputTokens === 2000)).toBe(true);
    // Settled at provider-reported usage, at the (unverified, highest) Opus 5 rate card: 10/50 USD per million tokens.
    expect(r.spentUsd).toBeCloseTo(r.calls.length * (5000 * 10 + 2000 * 50) / 1e6, 4);
    // The shared fixture has no red flags; guidance items show metrics are taken from the finished report.
    expect(r.arms[0].quality?.redFlags).toBe(0);
    expect(r.arms[0].quality?.guidanceItems).toBeGreaterThan(0);
    expect(r.arms[0].sectionTimingsMs).toBeDefined();
    // Control 5: no document text or model output in the results.
    const json = JSON.stringify(r);
    expect(json).not.toContain("SYNTHETIC-DOC-MARKER");
    expect(json).not.toContain(String((COMPLETE_ANALYSIS as any).fileSummary).slice(0, 40));
  });

  it("never sends a call whose worst case would pass the cap; the comparison stops and later arms do not run", async () => {
    const generate = simulated();
    // One Forensic section call reserves max_tokens (>= 4,500) x USD 50/M alone, well above USD 0.10.
    const r = await runComparison({ kind: "SIMULATED", arms: ["sectioned-standard", "consolidated"], documentText: DOC, generate, model: "claude-opus-5", capUsd: 0.1 });
    expect(generate).not.toHaveBeenCalled();
    expect(r.spentUsd).toBe(0);
    expect(r.stoppedByBudget).toBe(true);
    expect(r.arms.map((a) => a.status)).toEqual(["budget_stopped", "not_run"]);
  });

  it("actual spend never exceeds the cap when the cap is reached part-way", async () => {
    const generate = simulated();
    const r = await runComparison({ kind: "SIMULATED", arms: ["sectioned-standard", "sectioned-compact", "consolidated"], documentText: DOC, generate, model: "claude-opus-5", capUsd: 2 });
    expect(r.spentUsd).toBeLessThanOrEqual(2);
    expect(r.calls.length).toBeGreaterThan(0);
    expect(r.stoppedByBudget).toBe(true);
  });

  it("a failed arm is recorded and does not fall back to another pipeline", async () => {
    const generate = vi.fn(async (params: any) => {
      if (params.stage === "consolidated_forensic") return { text: "{}", usage: { input_tokens: 10, output_tokens: 10 }, model: "claude-opus-5", durationMs: 1, stopReason: "end_turn" };
      const body = isVerificationRequest(params) ? completeVerification(VERIFICATION_RESULT as any, params) : COMPLETE_ANALYSIS;
      return { text: JSON.stringify(body), usage: { input_tokens: 10, output_tokens: 10 }, model: "claude-opus-5", durationMs: 1, stopReason: "end_turn" };
    }) as unknown as GenerateFn;
    const r = await runComparison({ kind: "SIMULATED", arms: ["consolidated"], documentText: DOC, generate, model: "claude-opus-5", capUsd: 50 });
    expect(r.arms[0].status).toBe("failed");
    expect(r.calls.every((c) => c.arm === "consolidated" && !c.stage.startsWith("section:"))).toBe(true);
  });
});

describe("paid run authorisation and data controls", () => {
  it("refuses without an approval naming the exact ceiling, or without a key", () => {
    expect(() => assertAuthorized({ ANTHROPIC_API_KEY: "k" }, 15)).toThrow(/approved-usd-15/);
    expect(() => assertAuthorized({ ANTHROPIC_API_KEY: "k", PAID_COMPARISON_AUTHORIZED: "approved-usd-18" }, 15)).toThrow();
    expect(() => assertAuthorized({ PAID_COMPARISON_AUTHORIZED: "approved-usd-15" }, 15)).toThrow(/ANTHROPIC_API_KEY/);
    expect(() => assertAuthorized({ ANTHROPIC_API_KEY: "k", PAID_COMPARISON_AUTHORIZED: "approved-usd-500" }, 500)).toThrow(/at most 50/);
    expect(() => assertAuthorized({ ANTHROPIC_API_KEY: "k", PAID_COMPARISON_AUTHORIZED: "approved-usd-15" }, 15)).not.toThrow();
  });

  it("refuses to write results inside the repository", () => {
    expect(() => assertOutsideRepo("eval/out.json", process.cwd())).toThrow(/outside the repository/);
    expect(() => assertOutsideRepo("../results/out.json", process.cwd())).not.toThrow();
  });

  it("parses arms and requires an explicit synthetic-document confirmation flag", () => {
    const a = parseArgs(["--doc", "d.txt", "--out", "../o.json", "--cap", "15"]);
    expect(a.arms).toEqual(["sectioned-standard", "sectioned-compact", "consolidated"]);
    expect(a.syntheticConfirmed).toBe(false);
    expect(() => parseArgs(["--arms", "sectioned-6x"])).toThrow(/Unknown arm/);
  });
});

describe("harness review fixes (2026-11-28)", () => {
  const FLAG_DOC = DOC + " The school concern was relayed to me by the intake worker.";
  const withFlags = (verdict: string) => vi.fn(async (params: any) => {
    const flagged = { ...COMPLETE_ANALYSIS, redFlags: [{ id: "rf1", severity: "Worth Raising With Counsel", category: "Hearsay", evidenceClassification: "HEARSAY", phraseDetected: "relayed to me by the intake worker", explanation: "Second-hand report.", verifyRequirement: "Request intake notes.", legalReference: "CYFSA s. 101", locationInDocument: "Paragraph 3" }] };
    const body = isVerificationRequest(params)
      ? completeVerification({ findings: [{ id: "rf1", verdict, recommendedSeverity: "Worth Raising With Counsel", note: "n" }], thresholds: [], overallAssessment: "a" }, params)
      : flagged;
    return { text: JSON.stringify(body), usage: { input_tokens: 10, output_tokens: 10 }, model: "claude-opus-5", durationMs: 1, stopReason: "end_turn" };
  }) as unknown as GenerateFn;

  it("counts findings verification removed as UNSUPPORTED (a lost finding is visible, not zero)", async () => {
    const r = await runComparison({ kind: "SIMULATED", arms: ["sectioned-standard"], documentText: FLAG_DOC, generate: withFlags("UNSUPPORTED"), model: "claude-opus-5", capUsd: 50 });
    expect(r.arms[0].quality?.redFlags).toBe(0);
    expect(r.arms[0].quality?.removedByVerification).toBe(1);
    expect(r.arms[0].quality?.verdicts.UNSUPPORTED).toBe(1);
    const kept = await runComparison({ kind: "SIMULATED", arms: ["sectioned-standard"], documentText: FLAG_DOC, generate: withFlags("SUPPORTED"), model: "claude-opus-5", capUsd: 50 });
    expect(kept.arms[0].quality).toMatchObject({ redFlags: 1, quotesVerified: 1, removedByVerification: 0 });
    expect(kept.arms[0].quality?.citationStatuses).toBeDefined();
    expect(kept.arms[0].quality?.thresholdCitationStatuses).toBeDefined();
  });

  it("a budget refusal absorbed by verification still stops the comparison", async () => {
    const base = simulated();
    const generate = vi.fn(async (params: any, model: string) => {
      if (isVerificationRequest(params)) throw new AnalyzerError("ANALYSIS_BUDGET_EXHAUSTED", 422, "budget", false);
      return (base as any)(params, model);
    }) as unknown as GenerateFn;
    const r = await runComparison({ kind: "SIMULATED", arms: ["sectioned-standard", "consolidated"], documentText: DOC, generate, model: "claude-opus-5", capUsd: 50 });
    expect(r.arms.map((a) => a.status)).toEqual(["budget_stopped", "not_run"]);
    expect(r.stoppedByBudget).toBe(true);
    expect(r.arms[0].capHeadroomUsdBeforeArm).toBe(50);
  });

  it("refuses any model other than the production Forensic model", async () => {
    await expect(runComparison({ kind: "SIMULATED", arms: ["sectioned-standard"], documentText: DOC, generate: simulated(), model: "claude-opus-5-5", capUsd: 50 })).rejects.toThrow(/not approved/);
  });

  it("adapter retries are never sent under one reservation", async () => {
    const generate = simulated();
    await runComparison({ kind: "SIMULATED", arms: ["sectioned-standard"], documentText: DOC, generate, model: "claude-opus-5", capUsd: 50 });
    expect((generate as any).mock.calls.every(([p]: any[]) => p.retries === 0)).toBe(true);
  });
});

describe("finding identities for the material-findings comparison (opt-in, synthetic documents)", () => {
  it("records each finding (kept and removed) only when saveFindings is set", async () => {
    const generate = vi.fn(async (params: any) => {
      const flagged = { ...COMPLETE_ANALYSIS, redFlags: [{ id: "rf1", severity: "CRITICAL", category: "Hearsay", evidenceClassification: "HEARSAY", phraseDetected: "relayed to me by the intake worker", explanation: "e", verifyRequirement: "v", legalReference: "CYFSA s. 101", locationInDocument: "p" }] };
      const body = isVerificationRequest(params) ? completeVerification({ findings: [{ id: "rf1", verdict: "UNSUPPORTED", note: "n" }], thresholds: [], overallAssessment: "a" }, params) : flagged;
      return { text: JSON.stringify(body), usage: { input_tokens: 10, output_tokens: 10 }, model: "claude-opus-5", durationMs: 1, stopReason: "end_turn" };
    }) as unknown as GenerateFn;
    const doc = DOC + " The concern was relayed to me by the intake worker.";
    const off = await runComparison({ kind: "SIMULATED", arms: ["sectioned-compact"], documentText: doc, generate, model: "claude-opus-5", capUsd: 50 });
    expect(off.arms[0].findings).toBeUndefined();
    const on = await runComparison({ kind: "SIMULATED", arms: ["sectioned-compact"], documentText: doc, generate, model: "claude-opus-5", capUsd: 50, saveFindings: true });
    expect(on.arms[0].findings).toEqual([expect.objectContaining({ category: "Hearsay", quote: "relayed to me by the intake worker", verdict: "UNSUPPORTED", removed: true })]);
  });
});
