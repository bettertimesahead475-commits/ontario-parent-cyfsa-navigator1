import { describe, expect, it } from "vitest";
import { ASSESSMENT_DISCLAIMER, PARENT_ASSESSMENT_DISCLAIMER, renderCaseAssessmentHtml, type CaseAssessmentView } from "./assessmentExport";

const VIEW: CaseAssessmentView = {
  createdAt: "2026-12-01T10:00:00.000Z",
  sourceCount: 2,
  documentsWithoutText: ["Scanned letter.pdf"],
  unpaginated: ["Synthetic letter.txt"],
  parent: {
    pointCount: 1,
    sections: [{
      category: "rights_concerns",
      entries: [{ text: "<script>alert(1)</script> no warrant", basis: "Possible legal concern to check (not a conclusion)", references: ["Synthetic affidavit.txt, page 1, paragraph 2"], category: "rights_concerns" }],
    }],
  },
  professional: [{
    category: "verified_facts",
    entries: [{
      text: "The affidavit says no warrant was produced.",
      basis: "Stated in the document (exact words)",
      quote: "No warrant & <b>produced</b>",
      sources: [{ id: "S2", reference: "Synthetic affidavit.txt, page 1, paragraph 2", text: "No warrant was produced to the respondent." }],
    }],
  }],
};

describe("renderCaseAssessmentHtml", () => {
  it("escapes every value, so document text cannot inject markup", () => {
    const html = renderCaseAssessmentHtml(VIEW, "parent");
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("states the source count, the notes about missing text and page numbers, and the disclaimer", () => {
    const html = renderCaseAssessmentHtml(VIEW, "parent");
    expect(html).toContain("Sources reviewed: 2.");
    expect(html).toContain("Not included (no readable text): Scanned letter.pdf.");
    expect(html).toContain("Page numbers unavailable for: Synthetic letter.txt. Shown as page 1.");
    expect(html).toContain(PARENT_ASSESSMENT_DISCLAIMER);
    expect(renderCaseAssessmentHtml(VIEW, "professional")).toContain(ASSESSMENT_DISCLAIMER);
  });

  it("gives the professional brief its quotation and source references, escaped", () => {
    const html = renderCaseAssessmentHtml(VIEW, "professional");
    expect(html).toContain("<blockquote>No warrant &amp; &lt;b&gt;produced&lt;/b&gt;</blockquote>");
    expect(html).toContain("Synthetic affidavit.txt, page 1, paragraph 2");
    expect(html).toContain("Case assessment: professional brief");
  });

  it("is a standalone page with a declared charset", () => {
    const html = renderCaseAssessmentHtml(VIEW, "parent");
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain('<meta charset="utf-8">');
  });
});
