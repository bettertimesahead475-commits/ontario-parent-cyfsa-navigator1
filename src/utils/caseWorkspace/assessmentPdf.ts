import { reportStampImage } from "../reportStamp";
/**
 * Native PDF for a case assessment (parent view or professional brief), built with pdf-lib and an embedded
 * Unicode font (Noto Sans, public/fonts, SIL Open Font License 1.1; see public/fonts/NOTICE.txt). Text is never
 * converted to look-alike ASCII: quotations, names, punctuation and legal references are drawn as written.
 *
 * A character the font has no glyph for is written as a visible code such as [U+4E2D] so the reader can see
 * that something was not drawn. It is never silently replaced. Pure: no DOM; font bytes are passed in.
 */
import { PDFDocument, rgb, type PDFFont, type PDFPage } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import {
  ASSESSMENT_DISCLAIMER, CASE_ASSESSMENT_LABELS, PARENT_ASSESSMENT_DISCLAIMER, PARENT_ASSESSMENT_TITLE, PARENT_CASE_ASSESSMENT_LABELS,
  REVIEW_LIST_LABELS, type CaseAssessmentView,
} from "./assessmentExport";

const PAGE_W = 595;
const PAGE_H = 842;
const MARGIN = 50;
const BOTTOM = 60;
const STAMP_SIZE = 72;
const STAMP_TOP = 18;
const CONTENT_TOP = STAMP_TOP + STAMP_SIZE + 12;
const WIDTH = PAGE_W - MARGIN * 2;

export const PDF_FONT_URLS = { regular: "/fonts/NotoSans-Regular.woff", bold: "/fonts/NotoSans-Bold.woff" } as const;

export interface PdfFontBytes { regular: Uint8Array; bold: Uint8Array }

/** Loads the bundled fonts. Throws if either cannot be loaded, so a PDF is never produced with missing fonts. */
export async function loadPdfFonts(fetcher: typeof fetch = fetch): Promise<PdfFontBytes> {
  const load = async (url: string) => {
    const res = await fetcher(url);
    if (!res.ok) throw new Error(`Font unavailable: ${url}`);
    return new Uint8Array(await res.arrayBuffer());
  };
  return { regular: await load(PDF_FONT_URLS.regular), bold: await load(PDF_FONT_URLS.bold) };
}

/**
 * Keeps every character the font can draw, unchanged. Control characters become spaces (layout only). Any other
 * character without a glyph becomes a visible [U+XXXX] code. Exported for tests.
 */
export function prepareText(text: string, hasGlyph: (codePoint: number) => boolean): string {
  let out = "";
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp === 0x0a || cp === 0x0d || cp === 0x09) out += " ";
    else if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) out += " ";
    else if (hasGlyph(cp)) out += ch;
    else out += `[U+${cp.toString(16).toUpperCase().padStart(4, "0")}]`;
  }
  return out;
}

/** Greedy word wrap by measured width. A single word longer than the line is broken by characters. */
export function wrapText(text: string, font: PDFFont, size: number, maxWidth: number): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split(/\r?\n/)) {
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

/** The footer text for one page, shared by the renderer and its tests. */
export function pageFooterLabel(index: number, total: number): string {
  return `Page ${index + 1} of ${total}`;
}

export async function renderCaseAssessmentPdf(
  view: CaseAssessmentView,
  kind: "parent" | "professional",
  fonts: PdfFontBytes,
): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  doc.setTitle(kind === "parent" ? PARENT_ASSESSMENT_TITLE : "Case assessment: professional brief");
  doc.setProducer("CYFSA Navigator");
  doc.setLanguage("en-CA");
  const stamp = await doc.embedJpg(reportStampImage);
  const font = await doc.embedFont(fonts.regular, { subset: true });
  const bold = await doc.embedFont(fonts.bold, { subset: true });
  const parsed = fontkit.create(fonts.regular) as unknown as { hasGlyphForCodePoint: (cp: number) => boolean };
  const t = (text: string) => prepareText(text, cp => parsed.hasGlyphForCodePoint(cp));

  let page: PDFPage = doc.addPage([PAGE_W, PAGE_H]);
  let y = PAGE_H - CONTENT_TOP;

  const ensure = (needed: number) => {
    if (y - needed < BOTTOM) {
      page = doc.addPage([PAGE_W, PAGE_H]);
      y = PAGE_H - CONTENT_TOP;
    }
  };
  const write = (text: string, size: number, f: PDFFont = font, indent = 0, after = 4) => {
    for (const line of wrapText(t(text), f, size, WIDTH - indent)) {
      ensure(size * 1.4);
      if (line) page.drawText(line, { x: MARGIN + indent, y: y - size, size, font: f, color: rgb(0.07, 0.09, 0.15) });
      y -= size * 1.4;
    }
    y -= after;
  };

  write(kind === "parent" ? PARENT_ASSESSMENT_TITLE : "Case assessment: professional brief", 16, bold, 0, 8);
  write(`Saved ${view.createdAt}. Sources reviewed: ${view.sourceCount}.`, 10);
  if (view.documentsWithoutText.length) write(`Not included (no readable text): ${view.documentsWithoutText.join(", ")}.`, 10);
  if (view.unpaginated.length) write(`Page numbers unavailable for: ${view.unpaginated.join(", ")}. Shown as page 1.`, 10);
  y -= 6;

  // The firewall's check, the type of a difference and an allegation's review lists, under the point they belong to.
  const extras = (e: CaseAssessmentView["parent"]["sections"][number]["entries"][number] | CaseAssessmentView["professional"][number]["entries"][number]) => {
    if (e.difference) write(`${e.difference.label}: ${e.difference.explanation}`, 8, font, 22, 1);
    if (e.review) {
      for (const { key, label } of REVIEW_LIST_LABELS) {
        write(`${label}: ${e.review[key].length ? e.review[key].map(c => c.reference).join("; ") : "none found in these documents"}`, 8, font, 22, 1);
      }
    }
    if (e.check) write(`${e.check.label}${e.check.note ? `. ${e.check.note}` : ""}`, 8, font, 22, 4);
  };

  if (kind === "parent") {
    for (const section of view.parent.sections) {
      write(PARENT_CASE_ASSESSMENT_LABELS[section.category], 12, bold, 0, 4);
      for (const e of section.entries) {
        write(`- ${e.text} (${e.basis})`, 10, font, 10, 1);
        write(e.references.join("; "), 8, font, 22, 6);
        extras(e);
      }
      y -= 4;
    }
  } else {
    for (const section of view.professional) {
      write(CASE_ASSESSMENT_LABELS[section.category], 12, bold, 0, 4);
      for (const e of section.entries) {
        write(`- ${e.text} (${e.basis})`, 10, font, 10, 2);
        if (e.quote) write(`Quote: "${e.quote}"`, 9, font, 22, 2);
        for (const s of e.sources) {
          write(s.reference, 8, bold, 22, 1);
          write(s.text, 8, font, 22, 6);
        }
        extras(e);
      }
      y -= 4;
    }
  }

  y -= 8;
  write(kind === "parent" ? PARENT_ASSESSMENT_DISCLAIMER : ASSESSMENT_DISCLAIMER, 9);

  // Every page carries the same footer: the report's own page numbers, so a printed copy can be checked page by page.
  // These numbers refer to this PDF, not to the source documents' page numbers, which are cited in the body.
  const pages = doc.getPages();
  pages.forEach((p, index) => {
    p.drawImage(stamp, { x: MARGIN, y: PAGE_H - STAMP_TOP - STAMP_SIZE, width: STAMP_SIZE, height: STAMP_SIZE });
    const label = pageFooterLabel(index, pages.length);
    const width = font.widthOfTextAtSize(label, 8);
    p.drawText(label, { x: (PAGE_W - width) / 2, y: 30, size: 8, font, color: rgb(0.35, 0.38, 0.45) });
  });
  return doc.save();
}
