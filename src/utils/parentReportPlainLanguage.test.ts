import { describe, expect, it } from "vitest";
import { buildParentReportView, explainLegalTerms } from "./parentReportView";

describe("explainLegalTerms", () => {
  it("adds a plain gloss after the first use of a legal term", () => {
    expect(explainLegalTerms("This is hearsay evidence.")).toBe(
      "This is hearsay (a statement repeated by someone who did not see or hear the event themselves) evidence.",
    );
  });

  it("does not add a second gloss when the text already explains the term", () => {
    const explained = "Hearsay (second-hand information) is weak.";
    expect(explainLegalTerms(explained)).toBe(explained);
  });

  it("glosses the Charter by its full name", () => {
    expect(explainLegalTerms("A Charter issue arose.")).toContain("Charter (the Canadian Charter of Rights and Freedoms)");
  });

  it("leaves text without legal terms unchanged", () => {
    expect(explainLegalTerms("The worker visited the home on Monday.")).toBe("The worker visited the home on Monday.");
  });
});

describe("buildParentReportView plain language", () => {
  const report = {
    documentType: "Affidavit",
    fileSummary: "The affidavit relies on hearsay from a neighbour.",
    redFlags: [
      {
        id: "rf1",
        category: "hearsay",
        phraseDetected: "The neighbour said the child was hungry.",
        explanation: "This is hearsay and the neighbour did not see it.",
        parentActionStep: "Ask for the neighbour's name.",
        verifyRequirement: "Check whether the neighbour was interviewed.",
        legalReference: "CYFSA, s. 81(2)",
      },
    ],
  };

  it("keeps the record quote exactly as written", () => {
    const view = buildParentReportView(report);
    expect(view.findings[0].evidenceDetail.quote).toBe("The neighbour said the child was hungry.");
    expect(view.findings[0].whatHappened).toContain("The neighbour said the child was hungry.");
  });

  it("explains legal terms in the analyzer's prose for the parent", () => {
    const view = buildParentReportView(report);
    expect(view.findings[0].whyItMatters).toContain("hearsay (a statement repeated");
    expect(view.summary[1].body).toContain("hearsay (a statement repeated");
  });
});
