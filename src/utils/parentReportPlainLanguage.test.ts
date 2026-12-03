import { describe, expect, it } from "vitest";
import { renderParentReportHtml } from "./parentReportPdf";
import { buildParentReportView, explainLegalTerms } from "./parentReportView";

describe("explainLegalTerms", () => {
  it("adds a plain gloss after the first use of a legal term", () => {
    expect(explainLegalTerms("This is hearsay evidence.")).toBe(
      "This is hearsay (second-hand: told by someone who did not see it) evidence.",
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
    expect(view.findings[0].whyItMatters).toContain("hearsay (second-hand");
    expect(view.summary[1].body).toContain("hearsay (second-hand");
  });
});

describe("Forensic Deep Scan presentation", () => {
  const forensicReport = {
    documentType: "Affidavit",
    fileSummary: "The affidavit relies on hearsay from a neighbour.",
    redFlags: [
      {
        id: "rf1",
        category: "hearsay",
        phraseDetected: "The neighbour said the child was hungry.",
        explanation: "This is hearsay and the neighbour did not see it.",
        locationInDocument: "Page 2, paragraph 5",
      },
      {
        id: "rf2",
        category: "procedural defect",
        phraseDetected: "No warrant was produced.",
        explanation: "The affidavit does not say what authority was used.",
        locationInDocument: "Page 3, paragraph 6",
      },
    ],
  };

  it("lists every point once at a glance, before the details, in the forensic export only", () => {
    const forensic = renderParentReportHtml(forensicReport, { documentTitle: "Synthetic", reportLabel: "Forensic Deep Scan", detail: "full" });
    const quick = renderParentReportHtml(forensicReport, { documentTitle: "Synthetic", reportLabel: "Quick Review", detail: "quick" });
    expect(forensic).toContain("<h2>At a glance</h2>");
    expect(forensic.indexOf("At a glance")).toBeLessThan(forensic.indexOf("Points raised in this document"));
    expect(forensic).toContain("Page 3, paragraph 6");
    expect(quick).not.toContain("At a glance");
  });
});
