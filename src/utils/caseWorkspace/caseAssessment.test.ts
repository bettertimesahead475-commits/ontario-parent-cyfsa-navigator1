import { describe, expect, it, vi } from "vitest";
import { buildSourcePacket, paragraphsOf, type CaseDocumentText } from "./caseSourcePacket";
import {
  AssessmentRejected, buildParentView, buildProfessionalView, packetFingerprint, paidRunDecision, validateCaseAssessment,
} from "./caseAssessment";

// Synthetic documents only.
const DOCS: CaseDocumentText[] = [
  {
    documentId: "doc-a", documentName: "Synthetic affidavit.pdf",
    extractedText: "[Page 1]\nThe applicant states the parent missed visits in March.\n\nNo warrant was produced to the respondent.\n\n[Page 2]\nChild A was taken to a place of safety on March 5.\n",
  },
  {
    documentId: "doc-b", documentName: "Synthetic letter.txt",
    extractedText: "The worker wrote that Child A was taken on March 7.\n\nNo other notes were attached.",
  },
];

const packet = buildSourcePacket(DOCS);
const src = (text: string) => packet.sources.find(s => s.text.includes(text))!;

describe("source packet", () => {
  it("numbers every paragraph of every document with its document, page and paragraph", () => {
    expect(packet.sources.map(s => s.id)).toEqual(["S1", "S2", "S3", "S4", "S5"]);
    expect(src("No warrant was produced")).toMatchObject({ document: "Synthetic affidavit.pdf", page: 1, paragraph: 2 });
    expect(src("taken to a place of safety")).toMatchObject({ document: "Synthetic affidavit.pdf", page: 2, paragraph: 1 });
  });

  it("flags a document with no page markers, and places its text on page 1 rather than guessing", () => {
    expect(packet.unpaginated).toEqual(["Synthetic letter.txt"]);
    expect(src("No other notes")).toMatchObject({ page: 1 });
  });

  it("splits paragraphs on blank lines and collapses whitespace", () => {
    expect(paragraphsOf("one   line\nwrapped\n\n\ntwo")).toEqual(["one line wrapped", "two"]);
  });
});

describe("validateCaseAssessment (mocked model responses)", () => {
  const good = {
    rights_concerns: [{ text: "The affidavit does not say what authority was used.", basis: "legal_concern", sources: [src("No warrant").id], quote: "No warrant was produced" }],
    date_conflicts: [{ text: "Child A is dated March 5 in one document and March 7 in the other.", basis: "analysis", sources: [src("place of safety").id, src("taken on March 7").id] }],
    allegations: [{ text: "The applicant says the parent missed visits.", basis: "allegation", sources: [src("missed visits").id] }],
    verified_facts: [{ text: "The affidavit states Child A was taken on March 5.", basis: "verified", sources: [src("place of safety").id], quote: "Child A was taken to a place of safety on March 5" }],
  };

  it("accepts a response whose every point is cited and whose quotations appear in the cited source", () => {
    expect(() => validateCaseAssessment(good, packet)).not.toThrow();
  });

  it("rejects a point that cites a source not in the packet (an invented reference)", () => {
    const bad = { allegations: [{ text: "Invented.", basis: "allegation", sources: ["S99"] }] };
    expect(() => validateCaseAssessment(bad, packet)).toThrow(AssessmentRejected);
  });

  it("rejects an uncited point", () => {
    expect(() => validateCaseAssessment({ allegations: [{ text: "No source.", basis: "allegation", sources: [] }] }, packet)).toThrow("uncited-point");
  });

  it("rejects a quotation that is not in the source it cites", () => {
    const bad = { rights_concerns: [{ text: "x", basis: "analysis", sources: [src("No warrant").id], quote: "Child B was never seen" }] };
    expect(() => validateCaseAssessment(bad, packet)).toThrow("quote-not-in-cited-source");
  });

  it("rejects a verified fact that has no exact quotation", () => {
    const bad = { verified_facts: [{ text: "x", basis: "verified", sources: [src("No warrant").id] }] };
    expect(() => validateCaseAssessment(bad, packet)).toThrow("verified-without-quote");
  });

  it("rejects an unknown category, an unknown basis and an empty response", () => {
    expect(() => validateCaseAssessment({ made_up: [] }, packet)).toThrow("unknown-category");
    expect(() => validateCaseAssessment({ allegations: [{ text: "x", basis: "proven", sources: [src("missed visits").id] }] }, packet)).toThrow("bad-basis");
    expect(() => validateCaseAssessment({}, packet)).toThrow("point-count");
  });
});

describe("parent and professional views", () => {
  const sections = validateCaseAssessment({
    allegations: [{ text: "The parent missed visits.", basis: "allegation", sources: [src("missed visits").id] }],
    rights_concerns: [{ text: "No warrant was produced.", basis: "legal_concern", sources: [src("No warrant").id] }],
    procedural_concerns: [{ text: "No warrant was produced.", basis: "analysis", sources: [src("No warrant").id, src("taken to a place of safety").id] }],
    verified_facts: [{ text: "Child A was taken on March 5.", basis: "verified", sources: [src("place of safety").id], quote: "taken to a place of safety on March 5" }],
  }, packet);

  it("puts rights and procedure first, and shows each repeated point once", () => {
    const parent = buildParentView(sections, packet);
    expect(parent.sections.map(s => s.category)).toEqual(["rights_concerns", "allegations", "verified_facts"]);
    expect(parent.sections[0].category).toBe("rights_concerns");
    const warrant = parent.sections.flatMap(s => s.entries).filter(e => e.text === "No warrant was produced.");
    expect(warrant).toHaveLength(1);
  });

  it("keeps every source of a merged point, so nothing is lost by merging", () => {
    const parent = buildParentView(sections, packet);
    const warrant = parent.sections.flatMap(s => s.entries).find(e => e.text === "No warrant was produced.")!;
    expect(warrant.references).toEqual([
      "Synthetic affidavit.pdf, page 1, paragraph 2",
      "Synthetic affidavit.pdf, page 2, paragraph 1",
    ]);
  });

  it("keeps every distinct point in the parent view (no point is dropped to shorten it)", () => {
    const total = Object.values(sections).flat().length;
    const parent = buildParentView(sections, packet);
    expect(parent.pointCount).toBe(total - 1); // exactly one repeated wording merged
  });

  it("gives the professional brief every point with its basis, quotation and full source text", () => {
    const brief = buildProfessionalView(sections, packet);
    const flat = brief.flatMap(c => c.entries);
    expect(flat).toHaveLength(Object.values(sections).flat().length);
    const verified = flat.find(e => e.text.startsWith("Child A"))!;
    expect(verified.basis).toBe("Stated in the document (exact words)");
    expect(verified.quote).toBe("taken to a place of safety on March 5");
    expect(verified.sources[0].reference).toBe("Synthetic affidavit.pdf, page 2, paragraph 1");
  });
});

describe("paid run guard", () => {
  it("never runs without an explicit parent request, entitlement, and a first run for this packet", () => {
    const paid = vi.fn();
    const cases = [
      { explicitParentRequest: false, entitled: true, alreadyRunForPacket: false, reason: "no-explicit-request" },
      { explicitParentRequest: true, entitled: false, alreadyRunForPacket: false, reason: "not-entitled" },
      { explicitParentRequest: true, entitled: true, alreadyRunForPacket: true, reason: "already-run-for-this-packet" },
    ];
    for (const c of cases) {
      const { reason, ...input } = c;
      const decision = paidRunDecision(input);
      expect(decision).toEqual({ allowed: false, reason });
      if (decision.allowed) paid();
    }
    expect(paid).not.toHaveBeenCalled();
    expect(paidRunDecision({ explicitParentRequest: true, entitled: true, alreadyRunForPacket: false }).allowed).toBe(true);
  });

  it("changes its fingerprint when the case documents change, so a new packet can be paid for once", () => {
    const again = buildSourcePacket([...DOCS, { documentId: "doc-c", documentName: "Synthetic order.txt", extractedText: "[Page 1]\nAn order.\n" }]);
    expect(packetFingerprint(again)).not.toBe(packetFingerprint(packet));
    expect(packetFingerprint(buildSourcePacket(DOCS))).toBe(packetFingerprint(packet));
  });
});
