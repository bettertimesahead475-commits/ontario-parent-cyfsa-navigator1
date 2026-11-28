// Forensic latency model. MEASUREMENT KIND: SIMULATED. No provider is called and nothing here is a production
// measurement. It runs the real Forensic scheduler (runSectionedAnalysis) with each provider call replaced by a timer,
// to show how concurrency changes the critical path. Real numbers need the owner-approved paid comparison
// (engineering/reviews/paid-comparison-budget-20261128.md); report those as REAL, never mix the two.
//
// Per-call durations (seconds). Observed: total Forensic run about 171 s on 2026-11-28 (14.7 KB document, one attempt).
// The per-section split below is the modelled set from engineering/reviews/release-candidate-20261126.md
// (assumptions, not measurements), with verification at 31 s.
import { afterEach, describe, expect, it, vi } from "vitest";
import { runSectionedAnalysis } from "../../api/services/analyzerSections";
import { completeVerification } from "../../api/analyzerTestFixtures";

type GenParams = Parameters<Parameters<typeof runSectionedAnalysis>[0]["generate"]>[0];

export const MEASUREMENT_KIND = "SIMULATED" as const;
const MODELLED_SECONDS: Record<string, number> = {
  "section:redFlags": 88, "section:chronology": 60, "section:guidance": 40, "section:timeline": 30,
  "section:overview": 25, "section:thresholds": 20, forensic_verification: 31,
};
/** Real milliseconds per modelled second. Small enough for CI, large enough that timer jitter stays under 1 s modelled. */
const MS_PER_SECOND = 4;

const SECTIONS: Record<string, unknown> = {
  "section:overview": { documentTitle: "Synthetic Application", fileSummary: "This synthetic document is a child protection application alleging a lack of supervision on October 12, 2026.", completenessScore: 80, evidenceStrengthIndex: { score: 60, components: {} } },
  "section:redFlags": { redFlags: [{ id: "rf1", severity: "Worth Raising With Counsel", category: "Hearsay", evidenceClassification: "HEARSAY", phraseDetected: "relayed to me by the intake worker", explanation: "Second-hand report.", verifyRequirement: "Request intake notes.", legalReference: "CYFSA s. 101", locationInDocument: "Paragraph 3" }] },
  "section:chronology": { chronology: [{ date: "January 9, 2026", event: "Referral received from the school.", locationInDocument: "Paragraph 3", evidenceClassification: "DOCUMENTARY" }], contradictions: [] },
  "section:guidance": { whatToVerify: ["Verify intake notes."], whatToAskALawyer: ["Question: Is the referral hearsay?"], whatIsMissing: ["Principal's statement."], lawyerCaseBrief: ["ISSUE: Hearsay referral."] },
  "section:thresholds": { thresholdAnalysis: [{ thresholdChecked: "Physical Harm Risk", isMet: "Not Met", reasoning: "No harm described." }] },
  "section:timeline": { proceduralTimelineViolations: [{ timelineRule: "30-Day Adjournment Limit", documentAssertion: "None.", evaluation: "Not applicable." }], charterAndHumanRightsIssues: ["Section 7.", "Section 15.", "CYFSA Section 2."] },
  forensic_verification: { findings: [{ id: "rf1", verdict: "SUPPORTED", recommendedSeverity: "Worth Raising With Counsel", note: "Supported." }], thresholds: [], overallAssessment: "Consistent." },
};
const DOC = "Synthetic affidavit. The school concern was relayed to me by the intake worker, Morgan Placeholder.";

async function simulate(maxConcurrency: number) {
  const t0 = Date.now();
  let calls = 0;
  const generate = async (options: GenParams) => {
    calls++;
    const stage = options.stage!;
    await new Promise((r) => setTimeout(r, (MODELLED_SECONDS[stage] ?? 0) * MS_PER_SECOND));
    const body = stage === "forensic_verification" ? completeVerification(SECTIONS[stage] as any, options) : SECTIONS[stage] ?? {};
    return { text: JSON.stringify(body), model: "simulated", durationMs: 0, stopReason: "end_turn" };
  };
  const run = await runSectionedAnalysis({
    mode: "full", documentText: DOC, primaryModel: "simulated", verificationModel: "simulated", requestId: `latency-model-${maxConcurrency}`,
    deadlineAt: Date.now() + 120_000, generate, maxConcurrency,
  });
  return { kind: MEASUREMENT_KIND, maxConcurrency, calls, modelledSeconds: Math.round((Date.now() - t0) / MS_PER_SECOND), run };
}

describe(`Forensic latency model (${MEASUREMENT_KIND}; not a production measurement)`, () => {
  it("concurrency 6 removes the second wave; the critical path is then redFlags plus verification", async () => {
    const at3 = await simulate(3);
    const at6 = await simulate(6);
    console.info(JSON.stringify({ tag: "[FORENSIC_LATENCY_MODEL]", kind: MEASUREMENT_KIND, results: [at3, at6].map(({ run: _r, ...rest }) => rest) }));
    expect(at3.run.report.forensicVerification?.status).toBe("completed");
    expect(at6.run.report.forensicVerification?.status).toBe("completed");
    // Same work either way: 6 sections plus 1 verification call. Concurrency changes time, not spend.
    expect(at3.calls).toBe(7);
    expect(at6.calls).toBe(7);
    const floor = MODELLED_SECONDS["section:redFlags"] + MODELLED_SECONDS.forensic_verification; // 119 s
    expect(at6.modelledSeconds).toBeGreaterThanOrEqual(floor - 2);
    expect(at6.modelledSeconds).toBeLessThan(floor + 15);
    expect(at6.modelledSeconds).toBeLessThanOrEqual(at3.modelledSeconds + 2);
  }, 30_000);
});

// Measured per-call durations from the REAL Stage 1 compact run (2026-11-28, claude-opus-5, 12.9 KB synthetic affidavit,
// ../paid-comparison-stage1.json). The schedule below is SIMULATED on the real scheduler. The split red-flag half is an
// ESTIMATE: about 3 s to first token plus half of the measured 3,353 output tokens at the measured ~96 tokens/s.
const MEASURED_COMPACT_SECONDS: Record<string, number> = {
  "section:redFlags": 37.4, "section:chronology": 33.1, "section:guidance": 28.8, "section:timeline": 19.6,
  "section:overview": 20.6, "section:thresholds": 14.8, forensic_verification: 18.5,
  "section:redFlags:part1": 20.5, "section:redFlags:part2": 20.5,
  // ESTIMATES: half the measured 3,201 chronology tokens; part 2 also carries the contradictions.
  "section:chronology:part1": 19.7, "section:chronology:part2": 23.0,
};

// Virtual time (fake timers): the schedule is exact and independent of machine load.
async function simulateCompact(maxConcurrency: number, redFlagParts?: 2, chronologyParts?: 2) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const t0 = Date.now();
  const generate = async (options: GenParams) => {
    const stage = options.stage!;
    // With the fan-out each verification covers about half the findings: ESTIMATE ~3 s to first token + ~820 tokens.
    const seconds = stage === "forensic_verification" && redFlagParts === 2 ? 11.5 : MEASURED_COMPACT_SECONDS[stage] ?? 0;
    await new Promise((r) => setTimeout(r, seconds * 1000));
    const key = stage.startsWith("section:redFlags") ? "section:redFlags" : stage.startsWith("section:chronology") ? "section:chronology" : stage;
    const body = stage === "forensic_verification" ? completeVerification(SECTIONS[stage] as any, options) : SECTIONS[key] ?? {};
    return { text: JSON.stringify(body), model: "simulated", durationMs: 0, stopReason: "end_turn" };
  };
  let done = false;
  const run = runSectionedAnalysis({ mode: "full", documentText: DOC, primaryModel: "simulated", verificationModel: "simulated", requestId: `latency-compact-${maxConcurrency}-${redFlagParts ?? 1}`, deadlineAt: Date.now() + 180_000, generate, maxConcurrency, ...(redFlagParts ? { redFlagParts } : {}), ...(chronologyParts ? { chronologyParts } : {}) })
    .finally(() => { done = true; });
  while (!done) await vi.advanceTimersByTimeAsync(100);
  await run;
  const seconds = Math.round((Date.now() - t0) / 100) / 10;
  vi.useRealTimers();
  return seconds;
}

describe(`Forensic compact latency model from REAL per-call timings (${MEASURED_COMPACT_SECONDS ? "SIMULATED schedule" : ""})`, () => {
  it("reproduces the measured 58 s, and shows the split red-flag path is the remaining lever", async () => {
    const compact3 = await simulateCompact(3);
    const compact6 = await simulateCompact(6);
    const split6 = await simulateCompact(6, 2);
    const splitBoth6 = await simulateCompact(6, 2, 2);
    console.info(JSON.stringify({ tag: "[FORENSIC_COMPACT_MODEL]", kind: "SIMULATED", measuredRealCompactSeconds: 58.1, compact3, compact6, split6, splitBoth6 }));
    expect(Math.abs(compact3 - 58.1)).toBeLessThanOrEqual(0.5); // reproduces the real run's 58.1 s
    expect(compact6).toBeCloseTo(55.9, 0); // concurrency alone: redFlags 37.4 + verification 18.5
    // split half 20.5 + per-part verification ~11.5 = 32; chronology (33.1) is now the critical path.
    expect(split6).toBeCloseTo(33.1, 0);
    // + chronology in two parts: red-flag half 20.5 + per-part verification 11.5 = 32.0 sets the path (guidance 28.8 next).
    expect(splitBoth6).toBeCloseTo(32.0, 0);
  }, 30_000);
});
