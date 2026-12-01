import { PDFDocument, StandardFonts } from "pdf-lib";
import { describe, expect, it } from "vitest";
import type { CaseAssessmentView } from "./assessmentExport";
import { renderCaseAssessmentPdf, toWinAnsi, wrapText } from "./assessmentPdf";

const VIEW: CaseAssessmentView = {
  createdAt: "2026-12-01T10:00:00.000Z",
  sourceCount: 2,
  documentsWithoutText: ["Scanned letter.pdf"],
  unpaginated: ["Synthetic letter.txt"],
  parent: {
    pointCount: 1,
    sections: [{
      category: "rights_concerns",
      entries: [{ text: "No warrant “is shown” — check it.", basis: "Possible legal concern to check (not a conclusion)", references: ["Synthetic affidavit.txt, page 1, paragraph 2"], category: "rights_concerns" }],
    }],
  },
  professional: [{
    category: "verified_facts",
    entries: [{
      text: "The affidavit says no warrant was produced.",
      basis: "Stated in the document (exact words)",
      quote: "No warrant was produced",
      sources: [{ id: "S2", reference: "Synthetic affidavit.txt, page 1, paragraph 2", text: "No warrant was produced to the respondent." }],
    }],
  }],
};

function manyEntries(count: number): CaseAssessmentView {
  const entries = Array.from({ length: count }, (_, i) => ({
    text: `Synthetic point ${i + 1}: the record states something that needs checking against its source.`,
    basis: "Analysis to check against the documents",
    references: [`Synthetic affidavit.txt, page ${(i % 5) + 1}, paragraph ${i + 1}`],
    category: "next_steps" as const,
  }));
  return { ...VIEW, parent: { pointCount: count, sections: [{ category: "next_steps", entries }] } };
}

describe("case assessment PDF", () => {
  it("produces a PDF that loads back with at least one page", async () => {
    const bytes = await renderCaseAssessmentPdf(VIEW, "parent");
    expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe("%PDF-");
    const loaded = await PDFDocument.load(bytes);
    expect(loaded.getPageCount()).toBeGreaterThanOrEqual(1);
    expect(loaded.getTitle()).toBe("Case assessment: parent view");
  });

  it("gives the professional brief its own title", async () => {
    const loaded = await PDFDocument.load(await renderCaseAssessmentPdf(VIEW, "professional"));
    expect(loaded.getTitle()).toBe("Case assessment: professional brief");
  });

  it("continues onto further pages rather than cutting entries off", async () => {
    const loaded = await PDFDocument.load(await renderCaseAssessmentPdf(manyEntries(150), "parent"));
    expect(loaded.getPageCount()).toBeGreaterThan(2);
  });

  it("does not fail on typographic quotes or characters outside the standard font", async () => {
    const odd = { ...VIEW, parent: { pointCount: 1, sections: [{ category: "rights_concerns" as const, entries: [{ text: "Emoji \u{1F600} and 中文 text", basis: "Allegation (a claim, not yet proven)", references: ["Synthetic affidavit.txt, page 1, paragraph 1"], category: "rights_concerns" as const }] }] } };
    await expect(renderCaseAssessmentPdf(odd, "parent")).resolves.toBeInstanceOf(Uint8Array);
  });
});

describe("PDF text helpers", () => {
  it("maps typographic characters to ASCII and anything else outside WinAnsi to a question mark", () => {
    expect(toWinAnsi("‘a’ “b” – c…")).toBe("'a' \"b\" - c...");
    expect(toWinAnsi("x中y")).toBe("x?y");
    expect(toWinAnsi("café")).toBe("café");
  });

  it("wraps words onto lines that fit, and keeps every word", () => {
    const font = { widthOfTextAtSize: (t: string) => t.length * 5 } as unknown as Parameters<typeof wrapText>[1];
    const lines = wrapText("one two three four five six seven", font, 10, 60);
    expect(lines.join(" ").split(/\s+/)).toEqual("one two three four five six seven".split(" "));
    for (const line of lines) expect(line.length * 5).toBeLessThanOrEqual(60);
  });

  it("breaks a word longer than a line rather than losing any of it", async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const word = "A".repeat(200);
    const lines = wrapText(word, font, 10, 100);
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.join("")).toBe(word);
  });
});
