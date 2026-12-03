/**
 * Offline end-to-end check of the parent-facing report on a SYNTHETIC affidavit.
 * No provider is called. The analyzer output and second-review output are hand-written fixtures.
 * The test runs the real verification merge, the real parent view and the real panel renderer,
 * then writes the HTML the customer would see so it can be printed to PDF.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { applyReportGuards, mergeVerification, verifyQuoteAgainstSource } from "../../api/services/analyzerSections";
import { buildParentReportView } from "../../src/utils/parentReportView";
import { ParentReportSection } from "../../src/components/ParentReportPanel";

const dir = __dirname;
const affidavit = readFileSync(resolve(dir, "synthetic-affidavit.md"), "utf8");
const load = (name: string) => JSON.parse(readFileSync(resolve(dir, name), "utf8"));

/** Same order as the pipeline: quotation and citation guards first, then the second review merge. */
function verifiedReport(): Record<string, any> {
  const report = applyReportGuards(load("raw-analysis.json"), affidavit);
  mergeVerification(report, load("second-review.json"), "opus");
  return report;
}

const plainText = (html: string) =>
  html.replace(/<[^>]+>/g, " ").replace(/&[a-z#0-9]+;/gi, " ").replace(/\s+/g, " ").trim();

describe("synthetic affidavit fixture", () => {
  it("every quotation the analyzer used is in the affidavit, except the one planted defect", () => {
    const raw = load("raw-analysis.json");
    const statuses = raw.redFlags.map((f: any) => [f.id, verifyQuoteAgainstSource(affidavit, f.phraseDetected)]);
    for (const [id, status] of statuses) {
      if (id === "rf6") expect(status).toBe("ABSENT");
      else expect(["EXACT", "NORMALIZED_WHITESPACE"], id).toContain(status);
    }
  });

  it("second review removes the misquoted finding and keeps the rest", () => {
    const report = verifiedReport();
    expect(report.redFlags.map((f: any) => f.id)).toEqual(["rf1", "rf2", "rf3", "rf4", "rf5", "rf7"]);
    expect(report.auditTrail.unsupportedFindings.map((f: any) => f.id)).toEqual(["rf6"]);
    expect(report.auditTrail.unsupportedFindings[0].reconciledStatus).toBe("MISQUOTED_REMOVED");
  });

  it("second review qualifies rather than deletes points that need records", () => {
    const report = verifiedReport();
    const rf7 = report.redFlags.find((f: any) => f.id === "rf7");
    expect(rf7.reconciledStatus).toBe("NEEDS_CONTEXT");
    expect(rf7.reconciliationNote).toMatch(/records/);
    const rf4 = report.redFlags.find((f: any) => f.id === "rf4");
    expect(rf4.reconciledStatus).toBe("OVERSTATED_RECONCILED");
  });

  it("parent view leads with rights and procedure points and uses plain headings", () => {
    const view = buildParentReportView(verifiedReport());
    expect(view.findings).toHaveLength(6);
    const headings = view.findings.map((f) => f.heading);
    expect(headings.slice(0, 3)).toEqual([
      "Possible problem with the process",
      "Possible rights concern",
      "Possible rights concern",
    ]);
    expect(headings.some((h) => /^Point \d+$/.test(h))).toBe(false);
  });

  it("parent view shows the analyzer's plain explanation for each point", () => {
    const view = buildParentReportView(verifiedReport());
    expect(view.findings[0].whyItMatters).toMatch(/does not say what legal authority/);
  });

  it("parent view keeps the statutory warning on citations that are not verified", () => {
    const view = buildParentReportView(verifiedReport());
    const rf2 = view.findings.find((f) => f.id === "rf2");
    expect(rf2?.whatTheLawSays).toContain("Statute citation unverified");
  });

  it("the parent report is concise: under 2,000 words of rendered text for a six-page affidavit", () => {
    const body = renderToStaticMarkup(React.createElement(ParentReportSection, { report: verifiedReport(), enabled: true }));
    const words = plainText(body).split(" ").length;
    expect(words).toBeLessThan(2000);
  });

  it("no internal finding ids reach the parent", () => {
    const body = renderToStaticMarkup(React.createElement(ParentReportSection, { report: verifiedReport(), enabled: true }));
    expect(plainText(body)).not.toMatch(/\brf\d+\b/);
  });

  it("the rights summary names the rights points instead of saying none were raised", () => {
    const view = buildParentReportView(verifiedReport());
    const rights = view.summary.find((p) => p.heading.startsWith("4."))!;
    expect(rights.body).toMatch(/Possible problem with the process/);
    expect(rights.body).not.toMatch(/No rights issues are listed/);
  });

  it("each lawyer question appears once in the report", () => {
    const body = renderToStaticMarkup(React.createElement(ParentReportSection, { report: verifiedReport(), enabled: true }));
    const count = (plainText(body).match(/Was the removal on 5 March 2026 lawful/g) || []).length;
    expect(count).toBe(1);
  });

  it("writes the parent-facing HTML the customer receives", () => {
    const report = verifiedReport();
    const body = renderToStaticMarkup(React.createElement(ParentReportSection, { report, enabled: true }));
    expect(body).toContain("Possible problem with the process");
    expect(body).toContain("The record says");
    const outDir = resolve(dir, "output");
    mkdirSync(outDir, { recursive: true });
    const page = `<!doctype html><html lang="en-CA"><head><meta charset="utf-8"><title>Parent report (synthetic)</title>
<style>
  body { font-family: Arial, Helvetica, sans-serif; color: #0f172a; max-width: 760px; margin: 24px auto; padding: 0 16px; line-height: 1.5; font-size: 15px; }
  h1 { font-size: 22px; margin: 0 0 4px; }
  .banner { background: #fff7ed; border: 1px solid #fdba74; padding: 8px 10px; border-radius: 6px; font-size: 13px; }
  details { border: 1px solid #cbd5e1; border-radius: 8px; padding: 8px 12px; margin-top: 10px; break-inside: avoid; }
  summary { cursor: pointer; font-weight: 600; }
  p { margin: 6px 0; }
  @media print { details { break-inside: avoid; } body { margin: 0; } }
</style></head><body>
<h1>Your document explained (synthetic example)</h1>
<p class="banner">Synthetic example for testing. Not a real case. This report gives legal information only, not legal advice. Check each point with a lawyer before relying on it.</p>
${body}
</body></html>`;
    writeFileSync(resolve(outDir, "parent-report.html"), page, "utf8");
    expect(readFileSync(resolve(outDir, "parent-report.html"), "utf8")).toContain("Parent report");
  });
});
