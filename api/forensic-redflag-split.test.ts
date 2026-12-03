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

describe("per-part verification with the red-flag fan-out", () => {
  function timedProvider(opts: { part2DelayMs?: number; verdictFor?: (id: string) => string; failPart2Verification?: boolean; criticalBoth?: boolean } = {}) {
    const t0 = Date.now();
    const events: { stage: string; at: number; findingIds: string[]; thresholds: number }[] = [];
    const generate = async (options: GenParams) => {
      const stage = options.stage!;
      const text = options.messages[0].content[0].text as string;
      if (stage === "section:redFlags:part2") await new Promise((r) => setTimeout(r, opts.part2DelayMs ?? 0));
      let body: unknown = SECTIONS[stage] ?? {};
      const sev = opts.criticalBoth ? "CRITICAL" : "Worth Raising With Counsel";
      if (stage === "section:redFlags:part1") body = { redFlags: [flag("rf1", "relayed to me by the intake worker", sev), flag("rf2", "An anonymous caller reported yelling")] };
      if (stage === "section:redFlags:part2") body = { redFlags: [flag("rf1", "The photograph is undated", sev), flag("rf2", "does not state the level")] };
      if (stage === "forensic_verification") {
        const findings = JSON.parse(text.slice(text.indexOf("<findings>") + 10, text.indexOf("</findings>")));
        const ids: string[] = findings.redFlags.map((f: any) => f.id);
        events.push({ stage, at: Date.now() - t0, findingIds: ids, thresholds: findings.thresholdAnalysis.length });
        if (opts.failPart2Verification && ids.some((id) => id.startsWith("b"))) return { text: "not json", model: "v", durationMs: 0, stopReason: "end_turn" };
        body = completeVerification({ findings: ids.map((id) => ({ id, verdict: opts.verdictFor?.(id) ?? "SUPPORTED", recommendedSeverity: sev, note: "n" })), thresholds: [], overallAssessment: `ok ${ids.join(",")}` }, options);
      } else {
        events.push({ stage, at: Date.now() - t0, findingIds: [], thresholds: 0 });
      }
      return { text: JSON.stringify(body), model: "m", durationMs: 0, stopReason: "end_turn" };
    };
    return { generate, events };
  }

  it("verifies each half as soon as it is ready; thresholds are verified once; the record covers every finding", async () => {
    const p = timedProvider({ part2DelayMs: 60 });
    const run = await runSectionedAnalysis({ ...base(p.generate), redFlagParts: 2, maxConcurrency: 6 });
    const verifications = p.events.filter((e) => e.stage === "forensic_verification");
    expect(verifications).toHaveLength(2);
    const thresholdCount = run.report.thresholdAnalysis.length;
    expect(thresholdCount).toBeGreaterThan(0);
    expect(verifications.map((v) => v.thresholds).sort((x, y) => x - y)).toEqual([0, thresholdCount]); // verified exactly once
    const part2Done = p.events.find((e) => e.stage === "section:redFlags:part2")!.at;
    expect(verifications[0].at).toBeLessThan(part2Done + 1); // part 1 was being verified while part 2 still ran
    expect(run.report.forensicVerification).toMatchObject({ status: "completed", checkedFindings: 4 + thresholdCount, totalFindings: 4 + thresholdCount, parts: 2 });
    expect(run.report.redFlags.map((f: any) => f.id)).toEqual(["rf1", "rf2", "rf3", "rf4"]);
    expect(run.report.redFlags.every((f: any) => f.forensicVerification?.verdict === "SUPPORTED" && f.quoteVerified === true)).toBe(true);
  });

  it("a finding judged UNSUPPORTED in one half is removed and kept in the audit trail", async () => {
    const p = timedProvider({ verdictFor: (id) => (id === "b2" ? "UNSUPPORTED" : "SUPPORTED") });
    const run = await runSectionedAnalysis({ ...base(p.generate), redFlagParts: 2, maxConcurrency: 6 });
    expect(run.report.redFlags.map((f: any) => f.phraseDetected)).not.toContain("does not state the level");
    expect(run.report.auditTrail?.unsupportedFindings?.map((f: any) => f.phraseDetected)).toContain("does not state the level");
  });

  it("keeps at most one CRITICAL across both halves", async () => {
    const p = timedProvider({ criticalBoth: true });
    const run = await runSectionedAnalysis({ ...base(p.generate), redFlagParts: 2, maxConcurrency: 6 });
    expect(run.report.redFlags.filter((f: any) => f.severity === "CRITICAL")).toHaveLength(1);
  });

  it("if one half's verification does not complete, the combined record is incomplete and says why", async () => {
    const p = timedProvider({ failPart2Verification: true });
    const run = await runSectionedAnalysis({ ...base(p.generate), redFlagParts: 2, maxConcurrency: 6 });
    expect(run.report.forensicVerification.status).toBe("incomplete");
    expect(String(run.report.forensicVerification.reason)).toMatch(/verif/i);
  });
});

describe("ANALYZER_FORENSIC_CHRONOLOGY_PARTS=2", () => {
  it("merges two date-ordered halves in date order, removes duplicates, keeps undated entries in their own part's order", async () => {
    const { mergeChronologyParts } = await import("./services/analyzerSections");
    const e = (date: string, event: string) => ({ date, event, locationInDocument: "p", evidenceClassification: "DOCUMENTARY" });
    const a = [e("January 9, 2026", "Referral."), e("Undated", "Note filed."), e("June 21, 2026", "Anonymous call.")];
    const b = [e("March 3, 2026", "Visit."), e("June 21, 2026", "Anonymous call."), e("September 4, 2026", "Photo.")];
    const merged = mergeChronologyParts(a, b, 25);
    // Jan 9, then the undated note (stays after its own part's previous entry), Mar 3, Jun 21 (once), Sep 4.
    expect(merged.map((x) => x.event)).toEqual(["Referral.", "Note filed.", "Visit.", "Anonymous call.", "Photo."]);
    expect(mergeChronologyParts(a, b, 3)).toHaveLength(3);
  });

  it("runs two chronology calls over the full document; only part 2 reports contradictions, from the whole document", async () => {
    const stages: string[] = []; const prompts: Record<string, string> = {};
    const generate = async (options: GenParams) => {
      const stage = options.stage!; stages.push(stage); prompts[stage] = options.messages[0].content[0].text;
      let body: unknown = SECTIONS[stage] ?? {};
      if (stage === "section:redFlags") body = { redFlags: [] };
      if (stage === "section:chronology:part1") body = { chronology: [{ date: "January 9, 2026", event: "Referral.", locationInDocument: "Para 1", evidenceClassification: "DOCUMENTARY" }], contradictions: [] };
      if (stage === "section:chronology:part2") body = { chronology: [{ date: "September 4, 2026", event: "Photo provided.", locationInDocument: "Para 3", evidenceClassification: "DOCUMENTARY" }], contradictions: [{ description: "Dates differ between paragraphs 1 and 3." }] };
      if (stage === "forensic_verification") body = completeVerification({ findings: [], thresholds: [], overallAssessment: "ok" }, options);
      return { text: JSON.stringify(body), model: "m", durationMs: 0, stopReason: "end_turn" };
    };
    const run = await runSectionedAnalysis({ ...base(generate), chronologyParts: 2, maxConcurrency: 6 });
    expect(stages).toEqual(expect.arrayContaining(["section:chronology:part1", "section:chronology:part2"]));
    expect(stages).not.toContain("section:chronology");
    expect(prompts["section:chronology:part1"]).toContain(DOC);
    expect(prompts["section:chronology:part1"]).toContain("Return contradictions as an empty array");
    expect(prompts["section:chronology:part2"]).toContain("compare the WHOLE document");
    expect(run.report.chronology.map((x: any) => x.event)).toEqual(["Referral.", "Photo provided."]);
    expect(run.report.contradictions).toHaveLength(1);
  });

  it("analyze.ts enables it only for the exact value '2'", () => {
    const src = readFileSync("functions/api/analyze.ts", "utf8");
    expect(src).toContain("...(env.ANALYZER_FORENSIC_CHRONOLOGY_PARTS === '2' ? { chronologyParts: 2 as const } : {}),");
  });
});

describe("review fixes (2026-11-28): fan-out and per-part verification", () => {
  const sev = "Worth Raising With Counsel";
  function prov(parts: { p1: any[]; p2: any[]; p2DelayMs?: number; p1DelayMs?: number; failPart1?: boolean }) {
    const verifications: string[][] = [];
    let part2Settled = false;
    const generate = async (options: GenParams) => {
      const stage = options.stage!;
      const text = options.messages[0].content[0].text as string;
      let body: unknown = SECTIONS[stage] ?? {};
      if (stage === "section:redFlags:part1") { await new Promise((r) => setTimeout(r, parts.p1DelayMs ?? 0)); if (parts.failPart1) throw new Error("bad key"); body = { redFlags: parts.p1 }; }
      if (stage === "section:redFlags:part2") { await new Promise((r) => setTimeout(r, parts.p2DelayMs ?? 0)); part2Settled = true; body = { redFlags: parts.p2 }; }
      if (stage === "section:redFlags") body = { redFlags: [...parts.p1, ...parts.p2] };
      if (stage === "forensic_verification") {
        const findings = JSON.parse(text.slice(text.indexOf("<findings>") + 10, text.indexOf("</findings>")));
        verifications.push(findings.redFlags.map((f: any) => f.quotedText));
        body = completeVerification({ findings: findings.redFlags.map((f: any) => ({ id: f.id, verdict: "SUPPORTED", recommendedSeverity: sev, note: "n" })), thresholds: [], overallAssessment: "ok" }, options);
      }
      return { text: JSON.stringify(body), model: "m", durationMs: 0, stopReason: "end_turn" };
    };
    return { generate, verifications, part2Settled: () => part2Settled };
  }

  it("a targeted red-flag re-run without thresholds keeps every red flag and verifies them (no silent loss)", async () => {
    const p = prov({ p1: [flag("rf1", "relayed to me by the intake worker")], p2: [flag("rf1", "The photograph is undated")] });
    const run = await runSectionedAnalysis({ ...base(p.generate), redFlagParts: 2, targetSections: ["redFlags"] });
    expect(run.report.redFlags.map((f: any) => f.phraseDetected)).toEqual(["relayed to me by the intake worker", "The photograph is undated"]);
    expect(run.report.forensicVerification.status).toBe("completed");
    expect(run.report.forensicVerification.checkedFindings).toBeGreaterThanOrEqual(2);
  });

  it("a quotation reported by both halves is verified once and appears once", async () => {
    const dup = "An anonymous caller reported yelling";
    const p = prov({ p1: [flag("rf1", dup)], p2: [flag("rf1", dup), flag("rf2", "The photograph is undated")], p2DelayMs: 30 });
    const run = await runSectionedAnalysis({ ...base(p.generate), redFlagParts: 2, maxConcurrency: 6 });
    expect(p.verifications.flat().filter((q) => q === dup)).toHaveLength(1);
    expect(run.report.redFlags.filter((f: any) => f.phraseDetected === dup)).toHaveLength(1);
  });

  it("each part contributes at most RED_FLAGS_PER_PART findings (enforced in code), so nothing verified is cut afterwards", async () => {
    const { RED_FLAGS_PER_PART } = await import("./services/analyzerSections");
    const many = Array.from({ length: 8 }, (_, i) => flag(`rf${i + 1}`, ["relayed to me by the intake worker", "An anonymous caller reported yelling", "The photograph is undated", "does not state the level", "Paragraph one", "Paragraph two", "Paragraph three", "Paragraph four"][i]));
    const p = prov({ p1: many, p2: [] });
    const run = await runSectionedAnalysis({ ...base(p.generate), redFlagParts: 2, maxConcurrency: 6 });
    expect(p.verifications.flat()).toHaveLength(RED_FLAGS_PER_PART);
    expect(run.report.redFlags).toHaveLength(RED_FLAGS_PER_PART);
    expect(run.report.auditTrail?.cappedFindings).toBeUndefined();
  });

  it("the final order does not depend on which half finishes first", async () => {
    const p = prov({ p1: [flag("rf1", "relayed to me by the intake worker")], p2: [flag("rf1", "The photograph is undated")], p1DelayMs: 40 });
    const run = await runSectionedAnalysis({ ...base(p.generate), redFlagParts: 2, maxConcurrency: 6 });
    expect(run.report.redFlags.map((f: any) => f.phraseDetected)).toEqual(["relayed to me by the intake worker", "The photograph is undated"]);
  });

  it("if one half fails, the other half's call settles before the section fails (no orphaned provider call)", async () => {
    const p = prov({ p1: [], p2: [flag("rf1", "The photograph is undated")], failPart1: true, p2DelayMs: 40 });
    await expect(runSectionedAnalysis({ ...base(p.generate), redFlagParts: 2, maxConcurrency: 6 })).rejects.toThrow();
    expect(p.part2Settled()).toBe(true);
  });

  it("the division never lands on a blank line and the marker cannot carry quotes or document tags", async () => {
    const { partDivision } = await import("./services/analyzerSections");
    const text = "A".repeat(50) + "\n\n" + 'He said "stop" <document>x</document>' + "\n" + "B".repeat(30);
    const { cut, marker } = partDivision(text);
    expect(text.slice(cut).startsWith("He said")).toBe(true);
    expect(marker).not.toContain('"');
    expect(marker).not.toMatch(/<\/?document>/);
    expect(marker.length).toBeGreaterThan(0);
  });

  it("chronology: ambiguous numeric dates (04/03/2026) are not reordered by guess", async () => {
    const { mergeChronologyParts } = await import("./services/analyzerSections");
    const e = (date: string, event: string) => ({ date, event });
    const merged = mergeChronologyParts([e("04/03/2026", "First part event.")], [e("February 1, 2026", "Second part event.")], 25);
    expect(merged.map((x: any) => x.event)).toEqual(["First part event.", "Second part event."]);
  });
});
