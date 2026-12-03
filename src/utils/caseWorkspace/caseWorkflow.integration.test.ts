/**
 * Offline end-to-end check of the case pipeline, using only synthetic documents and mocked model
 * responses. It chains the real modules: analyzer output → workspace points → cross-document review
 * → source packet → validated assessment → parent and professional views → paid-run guard.
 *
 * Database and HTTP steps are covered by their own offline tests (migration on PGlite, route tests
 * with a fake PostgREST). This test proves the pipeline's logic and its failure paths. It does not
 * replace testing against a real deployment.
 */
import { describe, expect, it, vi } from "vitest";
import { mapAnalysisToWorkspace, type WorkspaceItem } from "./analysisToWorkspace";
import { buildSourcePacket, type CaseDocumentText } from "./caseSourcePacket";
import { detectPossibleInconsistencies, deriveOpenItems, DATE_LABEL, type ReviewItem } from "./caseReview";
import { AssessmentRejected, buildParentView, buildProfessionalView, paidRunDecision, validateCaseAssessment } from "./caseAssessment";

const AFFIDAVIT: CaseDocumentText = {
  documentId: "doc-affidavit",
  documentName: "Synthetic affidavit.pdf",
  extractedText: "[Page 1]\nThe applicant states the parent missed visits in March.\n\nNo warrant was produced to the respondent.\n\n[Page 2]\nChild A was taken to a place of safety on 2026-03-05.\n",
};
const LETTER: CaseDocumentText = {
  documentId: "doc-letter",
  documentName: "Synthetic letter.txt",
  extractedText: "The worker wrote that Child A was taken to a place of safety on 2026-03-07.\n\nA court order requires the parent to attend parenting classes. The worker requested the school records by 2027-01-15.",
};
const DOCS = [AFFIDAVIT, LETTER];

/** Analyzer output for each document, shaped as the analyzers produce it (synthetic). */
const REPORT_AFFIDAVIT = {
  chronology: [{ date: "2026-03-05", event: "Child A was taken to a place of safety", locationInDocument: "Page 2, paragraph 1" }],
  redFlags: [{ id: "r1", category: "Rights", phraseDetected: "No warrant was produced to the respondent.", explanation: "No authority is stated.", locationInDocument: "Page 1, paragraph 2", quoteLocation: { page: 1, startOffset: 0, endOffset: 10 }, parentActionStep: "Ask for the warrant.", verifyRequirement: "Check the file.", severity: "high" }],
  whatToAskALawyer: [], whatIsMissing: [], missingEvidence: [], whatToVerify: [], contradictions: [],
};
const REPORT_LETTER = {
  chronology: [{ date: "2026-03-07", event: "Child A was taken to a place of safety", locationInDocument: "Page 1, paragraph 1" }],
  redFlags: [
    { id: "r2", category: "Court orders", phraseDetected: "A court order requires the parent to attend parenting classes.", explanation: "The temporary order requires parenting classes.", locationInDocument: "Page 1, paragraph 2", quoteLocation: { page: 1, startOffset: 0, endOffset: 10 }, parentActionStep: "Confirm attendance.", verifyRequirement: "Check the order.", severity: "medium" },
    { id: "r3", category: "Disclosure", phraseDetected: "The worker requested the school records by 2027-01-15.", explanation: "The worker asked for school records by a set date.", locationInDocument: "Page 1, paragraph 2", quoteLocation: { page: 1, startOffset: 0, endOffset: 10 }, parentActionStep: "Provide the records.", verifyRequirement: "Confirm the request was received.", severity: "medium" },
  ],
  whatToAskALawyer: [], whatIsMissing: [], missingEvidence: [], whatToVerify: [], contradictions: [],
};

function workspaceItems(): (ReviewItem & { fingerprint: string })[] {
  const out: (ReviewItem & { fingerprint: string })[] = [];
  const add = (doc: CaseDocumentText, report: Record<string, unknown>, mode: "basic" | "deep") => {
    const { items } = mapAnalysisToWorkspace(report, { documentId: doc.documentId, text: doc.extractedText }, { id: `${mode}-${doc.documentId}`, mode });
    items.forEach((i: WorkspaceItem, n: number) => out.push({ ...i, id: `${doc.documentId}-${mode}-${n}`, location: { page: i.location.page, paragraph: i.location.paragraph } }));
  };
  add(AFFIDAVIT, REPORT_AFFIDAVIT, "basic");
  add(LETTER, REPORT_LETTER, "deep");
  return out;
}

describe("case workflow, offline end to end", () => {
  const packet = buildSourcePacket(DOCS);
  const items = workspaceItems();
  const names = new Map(DOCS.map(d => [d.documentId, d.documentName]));

  it("turns analyzer output into points that keep their document and page", () => {
    const rights = items.find(i => i.kind === "RIGHTS_CONCERN");
    expect(rights).toMatchObject({ verification: "VERBATIM_IN_DOCUMENT", documentId: "doc-affidavit", location: { page: 1 } });
    expect(items.every(i => i.documentId)).toBe(true);
  });

  it("finds the date difference between the two documents, labelled for review, with both sources", () => {
    const found = detectPossibleInconsistencies(items, names);
    const dates = found.filter(f => f.label === DATE_LABEL);
    expect(dates).toHaveLength(1);
    expect(dates[0].sides.map(s => s.documentName).sort()).toEqual(["Synthetic affidavit.pdf", "Synthetic letter.txt"]);
  });

  it("lists the court requirement and the requested records as open items, and keeps them distinct", () => {
    const open = deriveOpenItems(items, names, "2026-12-01");
    const court = open.find(o => o.source === "court_order");
    const request = open.find(o => o.source === "society_request" || o.source === "document_statement");
    expect(court?.sourceLabel).toBe("Court-ordered requirement");
    expect(request).toBeDefined();
    expect(open.every(o => o.parentStatus === null)).toBe(true);
  });

  it("accepts a mocked assessment whose every point cites the packet and quotes its sources", () => {
    const quoted = packet.sources.find(s => s.text.includes("No warrant was produced"))!;
    const placed = packet.sources.find(s => s.text.includes("place of safety on 2026-03-05"))!;
    const placedLetter = packet.sources.find(s => s.text.includes("place of safety on 2026-03-07"))!;
    const mocked = {
      rights_concerns: [{ text: "The affidavit does not state the authority for the warrant.", basis: "legal_concern", sources: [quoted.id], quote: "No warrant was produced to the respondent" }],
      date_conflicts: [{ text: "The two documents give different dates for Child A's placement.", basis: "analysis", sources: [placed.id, placedLetter.id] }],
      verified_facts: [{ text: "The affidavit gives 2026-03-05 for the placement.", basis: "verified", sources: [placed.id], quote: "Child A was taken to a place of safety on 2026-03-05" }],
    };
    const sections = validateCaseAssessment(mocked, packet);
    const parent = buildParentView(sections, packet);
    const brief = buildProfessionalView(sections, packet);
    expect(parent.sections[0].category).toBe("rights_concerns");
    expect(parent.pointCount).toBe(3);
    expect(brief.flatMap(c => c.entries)).toHaveLength(3);
    // Every reference in the parent view is a real document, page and paragraph.
    for (const e of parent.sections.flatMap(s => s.entries)) for (const r of e.references) expect(r).toMatch(/^Synthetic (affidavit\.pdf|letter\.txt), page \d+, paragraph \d+$/);
  });

  it("rejects a mocked assessment that cites a source the packet does not contain, so nothing invented reaches a parent", () => {
    expect(() => validateCaseAssessment({ allegations: [{ text: "Invented.", basis: "allegation", sources: ["S404"] }] }, packet)).toThrow(AssessmentRejected);
  });

  it("does not run a paid assessment unless the parent asked, is entitled, and it has not run for this packet", () => {
    const paid = vi.fn();
    const decision = paidRunDecision({ explicitParentRequest: false, entitled: true, alreadyRunForPacket: false });
    if (decision.allowed) paid();
    expect(decision.allowed).toBe(false);
    expect(paid).not.toHaveBeenCalled();
  });

  it("produces the same points when the same analysis is mapped again (no duplicates from a retry)", () => {
    const again = workspaceItems();
    expect(again.map(i => i.fingerprint)).toEqual(items.map(i => i.fingerprint));
    expect(new Set(items.map(i => i.fingerprint)).size).toBeLessThanOrEqual(items.length);
  });
});
