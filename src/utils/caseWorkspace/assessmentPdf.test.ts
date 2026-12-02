import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PDFDocument, StandardFonts } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import { describe, expect, it } from "vitest";
import type { CaseAssessmentView } from "./assessmentExport";
import { loadPdfFonts, pageFooterLabel, prepareText, renderCaseAssessmentPdf, wrapText, type PdfFontBytes } from "./assessmentPdf";

const FONT_DIR = fileURLToPath(new URL("../../../public/fonts/", import.meta.url));
const FONTS: PdfFontBytes = {
  regular: new Uint8Array(readFileSync(`${FONT_DIR}NotoSans-Regular.woff`)),
  bold: new Uint8Array(readFileSync(`${FONT_DIR}NotoSans-Bold.woff`)),
};
const REGULAR_GLYPHS = fontkit.create(FONTS.regular) as unknown as { hasGlyphForCodePoint: (cp: number) => boolean };
const hasGlyph = (cp: number) => REGULAR_GLYPHS.hasGlyphForCodePoint(cp);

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
      quote: "No warrant was produced — “see para. 2”",
      sources: [{ id: "S2", reference: "Synthetic affidavit.txt, page 1, paragraph 2", text: "No warrant was produced to the respondent… (Synthetic)." }],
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
    const bytes = await renderCaseAssessmentPdf(VIEW, "parent", FONTS);
    expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe("%PDF-");
    const loaded = await PDFDocument.load(bytes);
    expect(loaded.getPageCount()).toBeGreaterThanOrEqual(1);
    expect(loaded.getTitle()).toBe("Case assessment: parent view");
  });

  it("gives the professional brief its own title", async () => {
    const loaded = await PDFDocument.load(await renderCaseAssessmentPdf(VIEW, "professional", FONTS));
    expect(loaded.getTitle()).toBe("Case assessment: professional brief");
  });

  it("numbers every page as Page n of total, on the same footer", async () => {
    const loaded = await PDFDocument.load(await renderCaseAssessmentPdf(manyEntries(150), "parent", FONTS));
    const total = loaded.getPageCount();
    expect(total).toBeGreaterThan(2);
    expect(pageFooterLabel(0, total)).toBe("Page 1 of " + total);
    expect(pageFooterLabel(total - 1, total)).toBe("Page " + total + " of " + total);
  });

  it("continues onto further pages rather than cutting entries off", async () => {
    const loaded = await PDFDocument.load(await renderCaseAssessmentPdf(manyEntries(150), "parent", FONTS));
    expect(loaded.getPageCount()).toBeGreaterThan(2);
  });

  it("embeds a Unicode font, so the document uses no standard non-embedded font", async () => {
    const loaded = await PDFDocument.load(await renderCaseAssessmentPdf(VIEW, "professional", FONTS));
    const objects = loaded.context.enumerateIndirectObjects().map(([, obj]) => String(obj));
    expect(objects.some(o => o.includes("/FontFile2"))).toBe(true);
    expect(objects.some(o => o.includes("/BaseFont /Helvetica"))).toBe(false);
  });

  it("rejects empty font bytes rather than producing a PDF with no text font", async () => {
    await expect(renderCaseAssessmentPdf(VIEW, "parent", { regular: new Uint8Array(), bold: FONTS.bold } as PdfFontBytes)).rejects.toThrow();
  });

  it("loads the bundled fonts through the given fetcher, and fails when a font is missing", async () => {
    const ok = await loadPdfFonts(async (url) => new Response(readFileSync(`${FONT_DIR}${String(url).split("/").pop()}`)));
    expect(ok.regular.length).toBeGreaterThan(10_000);
    await expect(loadPdfFonts(async () => new Response("missing", { status: 404 }))).rejects.toThrow(/Font unavailable/);
  });
});

describe("PDF text handling", () => {
  it("keeps quotations, dashes, ellipses and accented letters exactly as written", () => {
    const quoted = "“Stated as written” — the child’s name is Zoë… (see s. 74(2))";
    expect(prepareText(quoted, hasGlyph)).toBe(quoted);
  });

  it("shows a character the font cannot draw as a visible code, never as a silent substitute", () => {
    expect(prepareText("x中y", hasGlyph)).toBe("x[U+4E2D]y");
    expect(prepareText("😀", hasGlyph)).toBe("[U+1F600]");
  });

  it("turns line breaks and control characters into spaces", () => {
    expect(prepareText("one\ttwo\r\nthree", hasGlyph)).toBe("one two  three");
  });

  it("wraps words onto lines that fit, and keeps every word", async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const words = "one two three four five six seven eight nine ten eleven twelve";
    const lines = wrapText(words, font, 10, 90);
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.join(" ").split(/\s+/)).toEqual(words.split(" "));
    for (const line of lines) expect(font.widthOfTextAtSize(line, 10)).toBeLessThanOrEqual(90);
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
