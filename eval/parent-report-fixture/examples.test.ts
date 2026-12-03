/**
 * Writes the customer-facing examples for the three analyzers from SYNTHETIC inputs, offline.
 * Quick Review and Forensic Deep Scan use the same parent renderer the in-app download uses.
 * Final Case Assessment uses its own synthetic matter report and renderer.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { applyReportGuards, mergeVerification } from "../../api/services/analyzerSections";
import { renderParentReportHtml } from "../../src/utils/parentReportPdf";
import { renderFinalAssessmentHtml } from "../../src/utils/finalAssessmentExport";

const dir = __dirname;
const outDir = resolve(dir, "output");
const affidavit = readFileSync(resolve(dir, "synthetic-affidavit.md"), "utf8");
const load = (name: string) => JSON.parse(readFileSync(resolve(dir, name), "utf8"));

function verified(): Record<string, any> {
  const report = applyReportGuards(load("raw-analysis.json"), affidavit);
  mergeVerification(report, load("second-review.json"), "opus");
  return report;
}

describe("customer-facing examples (synthetic)", () => {
  it("writes the Quick Review and Forensic Deep Scan parent reports", () => {
    mkdirSync(outDir, { recursive: true });
    const common = { documentTitle: "Affidavit of Worker W. Tester (synthetic)" };
    writeFileSync(resolve(outDir, "example-quick-review.html"),
      renderParentReportHtml(verified(), { ...common, reportLabel: "Quick Review", detail: "quick" }), "utf8");
    writeFileSync(resolve(outDir, "example-forensic-deep-scan.html"),
      renderParentReportHtml(verified(), { ...common, reportLabel: "Forensic Deep Scan" }), "utf8");
    expect(readFileSync(resolve(outDir, "example-quick-review.html"), "utf8")).toContain("Quick Review: your document explained");
  });

  it("writes the Final Case Assessment example from synthetic matter sources", () => {
    const sources = [
      { id: "s1", document: "Affidavit of Worker W. Tester (synthetic)", page: 2, text: "3 March 2026: A neighbour called the Society about shouting in the home. The neighbour did not say what was said." },
      { id: "s2", document: "Affidavit of Worker W. Tester (synthetic)", page: 3, text: "5 March 2026: Child A was taken to a place of safety. No warrant was produced to the Respondent." },
      { id: "s3", document: "Case conference minutes (synthetic)", page: 1, text: "12 March 2026: Respondent's lawyer not invited. Society position: safety plan not requested." },
    ];
    const report: any = {
      reportId: "00000000-0000-4000-8000-000000000001",
      matterId: "00000000-0000-4000-8000-000000000002",
      title: "Example matter (synthetic)",
      createdAt: "2026-03-20T12:00:00.000Z",
      allowance: "One shared Deep Scan credit per new matter source set.",
      sources,
      sections: {
        overview: [
          { text: "The Society asks for six months of care for Child A. Its main evidence is the worker's affidavit and a neighbour's report.", sources: ["s1", "s2"] },
        ],
        chronology: [
          { text: "3 March 2026: neighbour call about shouting.", sources: ["s1"] },
          { text: "5 March 2026: Child A taken to a place of safety.", sources: ["s2"] },
          { text: "12 March 2026: case conference held without the parent's lawyer.", sources: ["s3"] },
        ],
        conflicts: [
          { text: "The affidavit says no safety plan was requested; the case conference minutes record the same. Ask why the Society did not try one.", sources: ["s2", "s3"] },
        ],
        gaps: [
          { text: "The apprehension record and police report for 5 March 2026 are not in the matter.", sources: ["s2"] },
          { text: "The neighbour's written statement is not in the matter.", sources: ["s1"] },
        ],
        questions: [
          { text: "Ask your lawyer whether the removal on 5 March 2026 was lawful as described.", sources: ["s2"] },
          { text: "Ask your lawyer whether a parent should be invited to a case conference.", sources: ["s3"] },
        ],
      },
    };
    const html = renderFinalAssessmentHtml(report);
    writeFileSync(resolve(outDir, "example-final-case-assessment.html"), html, "utf8");
    expect(html).toContain("What this case is about");
    expect(html).toContain("Questions for your lawyer");
  });
});
