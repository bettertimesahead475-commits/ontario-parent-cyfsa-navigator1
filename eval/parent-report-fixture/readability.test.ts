/**
 * Readability of the parent-facing exports, measured offline on the saved synthetic outputs.
 * Original quotations (text in quotation marks) and statutory citations are excluded: they must stay exact.
 * No provider is called.
 *
 * The ceilings below are regression limits set at the level measured after the plain-language pass. They are
 * NOT the Grade 6-8 target. Analyzer-written sentences in the Basic Review and Forensic Deep Scan still measure
 * above Grade 8; lowering the ceilings needs analyzer prose to change, which requires a verified paid run.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { readability } from "../../src/utils/parentReportView";

const dir = resolve(__dirname, "output");

/** Plain prose a parent reads: tags, quotations and statute citations removed. */
export function explanatoryText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&[a-z#0-9]+;/gi, " ")
    .replace(/[“"][^“”"]*[”"]/g, " ")
    .replace(/\b[A-Za-z.]*(?:Act|Rules|Code|Charter)?,?\s*(?:R\.S\.O\.|S\.O\.|O\. Reg\.|s\.|ss\.)\s*[\w()., -]*\d[\w()., -]*/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const CEILINGS: Record<string, { grade: number; wordsPerSentence: number }> = {
  "example-quick-review.html": { grade: 8.5, wordsPerSentence: 11.5 },
  "example-forensic-deep-scan.html": { grade: 8.8, wordsPerSentence: 13 },
  "example-final-case-assessment.html": { grade: 7.5, wordsPerSentence: 9 },
};

describe("parent-facing readability (synthetic exports)", () => {
  for (const [file, ceiling] of Object.entries(CEILINGS)) {
    it(`${file}: explanatory prose stays within the regression ceiling`, () => {
      const html = readFileSync(resolve(dir, file), "utf8");
      const r = readability(explanatoryText(html));
      expect(r.gradeLevel, `${file} grade`).toBeLessThanOrEqual(ceiling.grade);
      expect(r.wordsPerSentence, `${file} words per sentence`).toBeLessThanOrEqual(ceiling.wordsPerSentence);
    });
  }
});
