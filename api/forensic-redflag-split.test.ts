import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { documentMidpoint, mergeRedFlagParts, runSectionedAnalysis } from "./services/analyzerSections";
import { completeVerification } from "./analyzerTestFixtures";

type GenParams = Parameters<Parameters<typeof runSectionedAnalysis>[0]["generate"]>[0];
const flag = (id: string, phrase: string, severity = "Worth Raising With Counsel") => ({
  id, severity, category: "Hearsay", evidenceClassification: "HEARSAY", phraseDetected: phrase,
  explanation: "Second-hand report.", verifyRequirement: "Request notes.", legalReference: "CYFSA s. 101", locationInDocument: "Para 1",
});

describe("red-flag fan-out helpers", () => {
  it("splits at the paragraph boundary nearest the middle", () => {
    const text = "aaaa\nbbbb\ncccc\ndddd";
    const cut = documentMidpoint(text);
    expect(text[cut - 1]).toBe("\n");
    expect(Math.abs(cut - text.length / 2)).toBeLessThanOrEqual(5);
    expect(documentMidpoint("no line breaks at all")).toBe(10);
  });

  it("merges halves: removes duplicate quotations, keeps the most severe within the cap, unique ids, document order", () => {
    const a = [flag("rf1", "Alpha  quote"), flag("rf2", "beta quote", "Affects Evidentiary Weight")];
    const b = [flag("rf1", "alpha quote"), flag("rf2", "gamma quote", "CRITICAL"), flag("rf3", "delta quote", "Affects Evidentiary Weight")];
    const merged = mergeRedFlagParts([a, b], 3);
    expect(merged.map((f) => f.phraseDetected)).toEqual(["Alpha  quote", "beta quote", "gamma quote"]);
    expect(merged.map((f) => f.id)).toEqual(["rf1", "rf2", "rf3"]);
    // The least severe of the overflow is dropped, not the critical one.
    expect(merged.some((f) => f.severity === "CRITICAL")).toBe(true);
  });
});

const DOC = [
  "Paragraph one. The worker said the school concern was relayed to me by the intake worker.",
  "Paragraph two. An anonymous caller reported yelling late at night.",
  "Paragraph three. The photograph is undated and does not show the child's face.",
  "Paragraph four. The laboratory report does not state the level.",
].join("\n");

const SECTIONS: Record<string, unknown> = {
  "section:overview": { documentTitle: "Synthetic", fileSummary: "This synthetic document is a child protection affidavit with hearsay and undated evidence.", completenessScore: 70, evidenceStrengthIndex: { score: 50, components: {} } },
  "section:chronology": { chronology: [{ date: "January 9, 2026", event: "Referral.", locationInDocument: "Para 1", evidenceClassification: "DOCUMENTARY" }], contradictions: [] },
  "section:guidance": { whatToVerify: ["Verify notes."], whatToAskALawyer: ["Is it hearsay?"], whatIsMissing: ["Statement."], lawyerCaseBrief: ["ISSUE: Hearsay."] },
  "section:thresholds": { thresholdAnalysis: [{ thresholdChecked: "Physical Harm Risk", isMet: "Not Met", reasoning: "No harm described." }] },
  "section:timeline": { proceduralTimelineViolations: [{ timelineRule: "30-Day Adjournment Limit", documentAssertion: "None.", evaluation: "Not applicable." }], charterAndHumanRightsIssues: ["Section 7.", "Section 15.", "CYFSA Section 2."] },
};

function provider() {
  const stages: string[] = [];
  const prompts: Record<string, string> = {};
  const generate = async (options: GenParams) => {
    const stage = options.stage!;
    stages.push(stage);
    prompts[stage] = options.messages[0].content[0].text;
    let body: unknown = SECTIONS[stage] ?? {};
    if (stage === "section:redFlags:part1") body = { redFlags: [flag("rf1", "relayed to me by the intake worker"), flag("rf2", "An anonymous caller reported yelling")] };
    if (stage === "section:redFlags:part2") body = { redFlags: [flag("rf1", "The photograph is undated"), flag("rf2", "does not state the level"), flag("rf3", "An anonymous caller reported yelling")] };
    if (stage === "section:redFlags") body = { redFlags: [flag("rf1", "relayed to me by the intake worker")] };
    if (stage === "forensic_verification") body = completeVerification({ findings: [], thresholds: [], overallAssessment: "ok" }, options);
    return { text: JSON.stringify(body), model: "m", durationMs: 0, stopReason: "end_turn" };
  };
  return { generate, stages, prompts };
}
const base = (generate: any) => ({ mode: "full" as const, documentText: DOC, primaryModel: "m", verificationModel: "v", requestId: "split", deadlineAt: Date.now() + 60_000, generate });

describe("ANALYZER_FORENSIC_REDFLAG_PARTS=2", () => {
  it("runs two red-flag calls over the full document with complementary part instructions; the merged list is guarded and verified", async () => {
    const p = provider();
    const run = await runSectionedAnalysis({ ...base(p.generate), redFlagParts: 2, maxConcurrency: 6 });
    expect(p.stages.filter((s) => s.startsWith("section:redFlags"))).toEqual(expect.arrayContaining(["section:redFlags:part1", "section:redFlags:part2"]));
    expect(p.stages).not.toContain("section:redFlags");
    for (const n of [1, 2]) {
      expect(p.prompts[`section:redFlags:part${n}`]).toContain(DOC); // whole document for context
      expect(p.prompts[`section:redFlags:part${n}`]).toContain(`report only red flags whose phraseDetected lies in Part ${n}`);
    }
    // Four distinct findings (the duplicate quotation is removed), unique ids, all quotes verified against the document.
    expect(run.report.redFlags.map((f: any) => f.id)).toEqual(["rf1", "rf2", "rf3", "rf4"]);
    expect(run.report.redFlags.every((f: any) => f.quoteVerified === true)).toBe(true);
    expect(run.report.forensicVerification?.status).toBe("completed");
  });

  it("is off by default: one red-flag call, prompts unchanged", async () => {
    const p = provider();
    await runSectionedAnalysis(base(p.generate));
    expect(p.stages.filter((s) => s.startsWith("section:redFlags"))).toEqual(["section:redFlags"]);
    expect(p.prompts["section:redFlags"]).not.toContain("PART 1 OF 2");
  });

  it("analyze.ts enables it only for the exact value '2'", () => {
    const src = readFileSync("functions/api/analyze.ts", "utf8");
    expect(src).toContain("...(env.ANALYZER_FORENSIC_REDFLAG_PARTS === '2' ? { redFlagParts: 2 as const } : {}),");
  });
});
