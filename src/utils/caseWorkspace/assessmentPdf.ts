/**
 * Native PDF for a case assessment (parent view or professional brief), built with pdf-lib, which the
 * project already depends on. Pure: no network and no DOM. Text is wrapped and paginated here.
 *
 * Standard PDF fonts only cover WinAnsi characters, so text is first mapped to that set: typographic quotes
 * and dashes become ASCII, and anything else outside it becomes "?". Words are never dropped.
 */
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from "pdf-lib";
import { ASSESSMENT_DISCLAIMER, CASE_ASSESSMENT_LABELS, type CaseAssessmentView } from "./assessmentExport";

const PAGE_W = 595;
const PAGE_H = 842;
const MARGIN = 50;
const BOTTOM = 60;
const WIDTH = PAGE_W - MARGIN * 2;

/** Maps text to characters the standard fonts can draw. Exported for tests. */
export function toWinAnsi(text: string): string {
  const mapped = text
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, "-")
    .replace(/…/g, "...")
    .replace(/[\t\r\n]+/g, " ");
  return Array.from(mapped, ch => {
    const code = ch.codePointAt(0) ?? 0;
    return (code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff) ? ch : "?";
  }).join("");
}

/** Greedy word wrap by measured width. A single word longer than the line is broken by characters. */
export function wrapText(text: string, font: PDFFont, size: number, maxWidth: number): string[] {
  const lines: string[] = [];
  for (const paragraph of toWinAnsi(text).split("\n")) {
    let line = "";
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      const candidate = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(candidate, size) <= maxWidth) { line = candidate; continue; }
      if (line) lines.push(line);
      let rest = word;
      while (font.widthOfTextAtSize(rest, size) > maxWidth) {
        let cut = rest.length - 1;
        while (cut > 1 && font.widthOfTextAtSize(rest.slice(0, cut), size) > maxWidth) cut -= 1;
        lines.push(rest.slice(0, cut));
        rest = rest.slice(cut);
      }
      line = rest;
    }
    lines.push(line);
  }
  return lines;
}

export async function renderCaseAssessmentPdf(view: CaseAssessmentView, kind: "parent" | "professional"): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setTitle(kind === "parent" ? "Case assessment: parent view" : "Case assessment: professional brief");
  doc.setProducer("CYFSA Navigator");
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);

  let page: PDFPage = doc.addPage([PAGE_W, PAGE_H]);
  let y = PAGE_H - MARGIN;

  const ensure = (needed: number) => {
    if (y - needed < BOTTOM) {
      page = doc.addPage([PAGE_W, PAGE_H]);
      y = PAGE_H - MARGIN;
    }
  };
  const write = (text: string, size: number, f: PDFFont = font, indent = 0, after = 4) => {
    for (const line of wrapText(text, f, size, WIDTH - indent)) {
      ensure(size * 1.4);
      if (line) page.drawText(line, { x: MARGIN + indent, y: y - size, size, font: f, color: rgb(0.07, 0.09, 0.15) });
      y -= size * 1.4;
    }
    y -= after;
  };

  write(kind === "parent" ? "Case assessment: parent view" : "Case assessment: professional brief", 16, bold, 0, 8);
  write(`Saved ${view.createdAt}. Sources reviewed: ${view.sourceCount}.`, 10);
  if (view.documentsWithoutText.length) write(`Not included (no readable text): ${view.documentsWithoutText.join(", ")}.`, 10);
  if (view.unpaginated.length) write(`Page numbers unavailable for: ${view.unpaginated.join(", ")}. Shown as page 1.`, 10);
  y -= 6;

  const sections = kind === "parent"
    ? view.parent.sections.map(s => ({ category: s.category, entries: s.entries }))
    : view.professional;

  for (const section of sections) {
    write(CASE_ASSESSMENT_LABELS[section.category], 12, bold, 0, 4);
    if (kind === "parent") {
      for (const e of view.parent.sections.find(s => s.category === section.category)!.entries) {
        write(`- ${e.text} (${e.basis})`, 10, font, 10, 1);
        write(e.references.join("; "), 8, font, 22, 6);
      }
    } else {
      for (const e of (section as { entries: CaseAssessmentView["professional"][number]["entries"] }).entries) {
        write(`- ${e.text} (${e.basis})`, 10, font, 10, 2);
        if (e.quote) write(`Quote: "${e.quote}"`, 9, font, 22, 2);
        for (const s of e.sources) {
          write(s.reference, 8, bold, 22, 1);
          write(s.text, 8, font, 22, 6);
        }
      }
    }
    y -= 4;
  }

  y -= 8;
  write(ASSESSMENT_DISCLAIMER, 9);
  return doc.save();
}
