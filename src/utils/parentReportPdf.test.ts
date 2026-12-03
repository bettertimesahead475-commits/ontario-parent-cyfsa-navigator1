import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { applyReportGuards, mergeVerification } from "../../api/services/analyzerSections";
import { PARENT_REPORT_DISCLAIMER, renderParentReportHtml } from "./parentReportPdf";
import { STATUTE_ROOT_URL } from "./statuteReference";

const fixtureDir = resolve(__dirname, "..", "..", "eval", "parent-report-fixture");
const affidavit = readFileSync(resolve(fixtureDir, "synthetic-affidavit.md"), "utf8");
const load = (name: string) => JSON.parse(readFileSync(resolve(fixtureDir, name), "utf8"));

function verified(): Record<string, any> {
  const report = applyReportGuards(load("raw-analysis.json"), affidavit);
  mergeVerification(report, load("second-review.json"), "opus");
  return report;
}

const options = { documentTitle: "Affidavit of Worker W. Tester (synthetic)", reportLabel: "Forensic Deep Scan" };

describe("parent-facing PDF", () => {
  it("renders the parent sections, key dates, legal checks and lawyer questions", () => {
    const html = renderParentReportHtml(verified(), options);
    expect(html).toContain("Forensic Deep Scan: your document explained");
    expect(html).toContain("Points raised in this document");
    expect(html).toContain("Key dates");
    expect(html).toContain("Legal checks");
    expect(html).toContain("Questions for your lawyer");
    expect(html).toContain(PARENT_REPORT_DISCLAIMER.replace(/&/g, "&amp;").slice(0, 40));
  });

  it("puts rights and procedure points before weaker points", () => {
    const html = renderParentReportHtml(verified(), options);
    expect(html.indexOf("Possible problem with the process")).toBeLessThan(html.indexOf("Second-hand information"));
  });

  it("links each cited CYFSA section to the official consolidation", () => {
    const html = renderParentReportHtml(verified(), options);
    expect(html).toContain(`href="${STATUTE_ROOT_URL}"`);
    expect(html).toContain("CYFSA s. 81(7)");
    expect(html).toContain("CYFSA s. 88");
  });

  it("does not show internal finding ids", () => {
    const html = renderParentReportHtml(verified(), options);
    expect(html).not.toMatch(/\brf\d+\b/);
  });

  it("escapes document titles and quotations", () => {
    const html = renderParentReportHtml(verified(), { ...options, documentTitle: "<script>alert(1)</script>" });
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;");
  });

  it("marks a redacted copy", () => {
    const html = renderParentReportHtml(verified(), { ...options, redacted: true });
    expect(html).toContain("This is a redacted copy");
  });

  it("states the report is not legal advice in plain words", () => {
    const html = renderParentReportHtml(verified(), options);
    expect(html).toContain("It is not legal advice");
  });

  it("a Quick Review gives the top points in full and lists every other point, dropping none", () => {
    const view = renderParentReportHtml(verified(), { ...options, reportLabel: "Quick Review", detail: "quick" });
    expect(view).toContain("Also raised (in brief)");
    for (const heading of ["Possible problem with the process", "Possible rights concern", "A claim that may not be backed up", "Second-hand information"]) {
      expect(view).toContain(heading);
    }
    const full = renderParentReportHtml(verified(), options);
    expect(view.length).toBeLessThan(full.length);
  });

  it("lists each lawyer question once", () => {
    const html = renderParentReportHtml(verified(), options);
    expect(html.split("Was the removal on 5 March 2026 lawful").length - 1).toBe(1);
  });
});
