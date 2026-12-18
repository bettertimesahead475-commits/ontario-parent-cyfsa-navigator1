/**
 * The Citation Firewall on FairFile's three fictional files (e2e/fixtures/casecore), with the same scripted model
 * answer the browser test uses. Synthetic text only; no model, no network.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { FAKE_QUOTE, walkthroughAssessment } from "../../../e2e/casecore-script";
import { AssessmentRejected, CATEGORY_ORDER, buildCaseAssessmentRequest, validateCaseAssessment } from "./caseAssessment";
import { FIREWALL_INSTRUCTIONS, firewallCaseAssessment } from "./caseFirewall";
import { buildSourcePacket } from "./caseSourcePacket";

const FILES = ["riverbend-affidavit.txt", "hillcrest-letter-scanned.txt", "riverbend-case-note.txt"];
const read = (f: string) => readFileSync(resolve(process.cwd(), "e2e/fixtures/casecore", f), "utf8");
const packet = buildSourcePacket(FILES.map((f, i) => ({ documentId: `doc-${i}`, documentName: f, extractedText: read(f) })));
const prompt = packet.sources.map(s => `[${s.id}] ${s.text}`).join("\n");
const idOf = (phrase: string) => packet.sources.find(s => s.text.replace(/\u2019/g, "'").includes(phrase))!.id;
const answer = () => JSON.parse(walkthroughAssessment(prompt));

describe("Citation Firewall on the three fictional files", () => {
  const { sections, summary } = firewallCaseAssessment(answer(), packet);

  it("holds back the invented quotation instead of showing it as a finding", () => {
    const shown = Object.entries(sections).filter(([c]) => c !== "unverified_points").flatMap(([, list]) => list ?? []);
    expect(shown.some(p => p.quote === FAKE_QUOTE)).toBe(false);
    expect(sections.unverified_points).toHaveLength(1);
    expect(sections.unverified_points![0]).toMatchObject({ quote: FAKE_QUOTE, check: { status: "unverified" } });
    expect(sections.unverified_points![0].check!.note).toContain("not found in the cited source or anywhere in the uploaded documents");
  });

  it("re-points a quotation cited to the wrong paragraph and says so", () => {
    const fact = sections.verified_facts!.find(p => p.quote?.startsWith("Sam told the teacher"))!;
    expect(fact.sources).toEqual([idOf("Sam told the teacher that he fell at the park")]);
    expect(fact.check).toMatchObject({ status: "relocated" });
    expect(fact.check!.note).toContain("hillcrest-letter-scanned.txt, page 1, paragraph 6");
  });

  it("keeps left arm against right forearm as a contradiction, and moves the move to later changes", () => {
    expect(sections.contradictions).toHaveLength(1);
    expect(sections.contradictions![0].difference?.type).toBe("direct_contradiction");
    expect(sections.later_changes).toHaveLength(1);
    expect(sections.later_changes![0].sources).toEqual([idOf("resides with Morgan Lee"), idOf("have since moved to 88 Birch Road")]);
    expect(sections.later_changes![0].difference?.type).toBe("changed_circumstances");
  });

  it("separates what supports, disputes or later changed each allegation", () => {
    expect(sections.allegations).toHaveLength(4);
    const bruise = sections.allegations![0];
    expect(bruise.check?.status).toBe("verified");
    expect(bruise.supports).toEqual([idOf("right forearm")]);
    // The parent's own explanation in the same affidavit stays a dispute; it is not a later change.
    expect(bruise.disputes).toEqual([idOf("Sam fell at the playground"), idOf("Sam told the teacher")]);
    expect(bruise.laterChanges).toEqual([]);
    const home = sections.allegations![2];
    expect(home.disputes).toEqual([]);
    expect(home.laterChanges).toEqual([idOf("working smoke detector was installed")]);
  });

  it("flags the incident report the letter says is enclosed", () => {
    expect(sections.missing_evidence).toHaveLength(1);
    expect(sections.missing_evidence![0].text).toContain("incident report dated February 20, 2026 is enclosed, but it is not among the uploaded documents");
    expect(sections.missing_evidence![0].sources).toEqual([idOf("is enclosed with this letter")]);
    expect(summary).toMatchObject({ unverified: 1, relocated: 1, missingAttachments: 1 });
  });

  it("no longer flags the report once a copy is uploaded", () => {
    const withReport = buildSourcePacket([
      ...FILES.map((f, i) => ({ documentId: `doc-${i}`, documentName: f, extractedText: read(f) })),
      { documentId: "doc-3", documentName: "Hillcrest incident report.txt", extractedText: "[Page 1]\nHILLCREST DAYCARE INCIDENT REPORT\n\nDate: February 20, 2026" },
    ]);
    const p2 = withReport.sources.map(s => `[${s.id}] ${s.text}`).join("\n");
    const r = firewallCaseAssessment(JSON.parse(walkthroughAssessment(p2)), withReport);
    expect(r.sections.missing_evidence ?? []).toHaveLength(0);
  });

  it("is what the strict validator would have rejected outright", () => {
    expect(() => validateCaseAssessment(answer(), packet)).toThrow(AssessmentRejected);
  });

  it("asks the model for the review lists only when the case review is on", () => {
    const off = buildCaseAssessmentRequest(packet);
    const on = buildCaseAssessmentRequest(packet, { firewall: true, extra: FIREWALL_INSTRUCTIONS });
    const textOf = (r: unknown) => JSON.stringify(r);
    expect(textOf(off)).not.toContain("laterChanges");
    expect(textOf(on)).toContain("laterChanges");
    expect(textOf(on)).toContain("later_changes");
    expect(CATEGORY_ORDER).toContain("unverified_points");
  });
});
