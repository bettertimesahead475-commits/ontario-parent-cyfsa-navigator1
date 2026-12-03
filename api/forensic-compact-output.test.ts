import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildSectionPrompt, buildVerificationPrompt, runSectionedAnalysis, type SectionKey } from "./services/analyzerSections";
import { completeVerification } from "./analyzerTestFixtures";

type GenParams = Parameters<Parameters<typeof runSectionedAnalysis>[0]["generate"]>[0];
const KEYS: SectionKey[] = ["overview", "redFlags", "chronology", "guidance", "thresholds", "timeline"];
const DOC = "Synthetic affidavit. The school concern was relayed to me by the intake worker, Morgan Placeholder.";
const limitsLine = (prompt: string) => prompt.split("\n").find((l) => l.startsWith("LIMITS: "))!;

describe("Forensic compact output profile (ANALYZER_FORENSIC_OUTPUT=compact)", () => {
  it("standard is the default and leaves every prompt exactly as before", () => {
    for (const key of KEYS) for (const mode of ["fast", "full"] as const) {
      expect(buildSectionPrompt(key, mode, DOC, undefined, "standard")).toBe(buildSectionPrompt(key, mode, DOC));
    }
  });

  it("compact changes only the LIMITS line, for every Forensic section; schema and quotation rules are unchanged", () => {
    for (const key of KEYS) {
      const standard = buildSectionPrompt(key, "full", DOC);
      const compact = buildSectionPrompt(key, "full", DOC, undefined, "compact");
      expect(limitsLine(compact)).not.toBe(limitsLine(standard));
      const strip = (p: string) => p.split("\n").filter((l) => !l.startsWith("LIMITS: ")).join("\n");
      expect(strip(compact)).toBe(strip(standard));
      expect(compact).toContain("Every direct quotation must be copied verbatim from the document.");
    }
  });

  it("compact keeps the same red-flag item count and the verbatim phraseDetected rule", () => {
    const line = limitsLine(buildSectionPrompt("redFlags", "full", DOC, undefined, "compact"));
    expect(line).toContain("At most 10 red flags");
    expect(line).toContain("phraseDetected must be copied verbatim");
    expect(line).toMatch(/explanation at most 2 sentences/);
  });

  it("runSectionedAnalysis sends the compact limits to every section call, and the report still passes guards and verification", async () => {
    const SECTIONS: Record<string, unknown> = {
      "section:overview": { documentTitle: "Synthetic Application", fileSummary: "This synthetic document is a child protection application alleging a lack of supervision.", completenessScore: 80, evidenceStrengthIndex: { score: 60, components: {} } },
      "section:redFlags": { redFlags: [{ id: "rf1", severity: "Worth Raising With Counsel", category: "Hearsay", evidenceClassification: "HEARSAY", phraseDetected: "relayed to me by the intake worker", explanation: "Second-hand report.", verifyRequirement: "Request intake notes.", legalReference: "CYFSA s. 101", locationInDocument: "Paragraph 3" }] },
      "section:chronology": { chronology: [{ date: "January 9, 2026", event: "Referral received.", locationInDocument: "Paragraph 3", evidenceClassification: "DOCUMENTARY" }], contradictions: [] },
      "section:guidance": { whatToVerify: ["Verify intake notes."], whatToAskALawyer: ["Is the referral hearsay?"], whatIsMissing: ["Principal's statement."], lawyerCaseBrief: ["ISSUE: Hearsay referral."] },
      "section:thresholds": { thresholdAnalysis: [{ thresholdChecked: "Physical Harm Risk", isMet: "Not Met", reasoning: "No harm described." }] },
      "section:timeline": { proceduralTimelineViolations: [{ timelineRule: "30-Day Adjournment Limit", documentAssertion: "None.", evaluation: "Not applicable." }], charterAndHumanRightsIssues: ["Section 7.", "Section 15.", "CYFSA Section 2."] },
      forensic_verification: { findings: [{ id: "rf1", verdict: "SUPPORTED", recommendedSeverity: "Worth Raising With Counsel", note: "Supported." }], thresholds: [], overallAssessment: "Consistent." },
    };
    const prompts: Record<string, string> = {};
    const generate = async (options: GenParams) => {
      const text = options.messages[0].content[0].text as string;
      prompts[options.stage!] = text;
      const body = options.stage === "forensic_verification" ? completeVerification(SECTIONS[options.stage] as any, options) : SECTIONS[options.stage!] ?? {};
      return { text: JSON.stringify(body), model: "m", durationMs: 0, stopReason: "end_turn" };
    };
    const run = await runSectionedAnalysis({ mode: "full", documentText: DOC, primaryModel: "m", verificationModel: "v", requestId: "compact-test", deadlineAt: Date.now() + 60_000, generate, outputProfile: "compact" });
    for (const key of KEYS) expect(limitsLine(prompts[`section:${key}`])).toBe(limitsLine(buildSectionPrompt(key, "full", DOC, undefined, "compact")));
    expect(run.report.forensicVerification?.status).toBe("completed");
    expect(run.report.redFlags[0].quoteVerified).toBe(true);
  });

  it("verification: standard prompt unchanged; compact shortens only the notes, keeping every verdict and rule", () => {
    const report = { redFlags: [{ id: "rf1", severity: "CRITICAL", phraseDetected: "x", quoteVerified: true }], thresholdAnalysis: [] };
    const standard = buildVerificationPrompt(report, DOC);
    expect(buildVerificationPrompt(report, DOC, "standard")).toBe(standard);
    const compact = buildVerificationPrompt(report, DOC, "compact");
    expect(compact).toContain("one sentence (at most 20 words) citing the passage that decides it");
    expect(standard).toContain("1-2 sentences citing the passage that decides it");
    for (const rule of ["SUPPORTED", "OVERSTATED", "UNSUPPORTED", "MISQUOTED", "NEEDS_CONTEXT", "Do not add new findings."]) expect(compact).toContain(rule);
  });

  it("analyze.ts enables compact only for the exact value 'compact' and passes it to the Forensic runner", () => {
    const src = readFileSync("functions/api/analyze.ts", "utf8");
    const call = src.slice(src.indexOf("run = await forensicRunner({"));
    expect(call.slice(0, 400)).toContain("outputProfile: env.ANALYZER_FORENSIC_OUTPUT === 'compact' ? 'compact' : 'standard'");
  });
});
