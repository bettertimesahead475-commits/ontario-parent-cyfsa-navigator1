/**
 * The case's source packet: every paragraph of every stored document, in document, page and
 * paragraph order, with a stable reference (S1, S2 …). A Final Case Assessment cites only these
 * references, so every statement can be traced back to the document, page and paragraph it came from.
 * Pure and deterministic: no model call happens here.
 */
import { splitPageText } from "./pageText";

export interface CaseDocumentText {
  documentId: string;
  documentName: string;
  /** Extracted text with "[Page N]" markers, as the extraction produced it. */
  extractedText: string;
}

export interface SourceRef {
  id: string;
  documentId: string;
  document: string;
  page: number;
  paragraph: number;
  text: string;
}

/** Paragraphs are blocks separated by blank lines within a page. */
export function paragraphsOf(pageText: string): string[] {
  return pageText.split(/\n\s*\n/).map(p => p.replace(/\s+/g, " ").trim()).filter(p => p.length > 0);
}

export interface SourcePacket {
  sources: SourceRef[];
  /** Documents that had no page markers. Their text is still included as page 1 but flagged. */
  unpaginated: string[];
}

export function buildSourcePacket(documents: CaseDocumentText[]): SourcePacket {
  const sources: SourceRef[] = [];
  const unpaginated: string[] = [];
  for (const doc of documents) {
    const pages = splitPageText(doc.extractedText);
    if (pages.length === 0) {
      const text = doc.extractedText.trim();
      if (text) unpaginated.push(doc.documentName);
      const paragraphs = text ? paragraphsOf(text) : [];
      paragraphs.forEach((t, i) => sources.push({ id: "", documentId: doc.documentId, document: doc.documentName, page: 1, paragraph: i + 1, text: t }));
      continue;
    }
    for (const page of pages) {
      paragraphsOf(page.text).forEach((t, i) => sources.push({ id: "", documentId: doc.documentId, document: doc.documentName, page: page.page, paragraph: i + 1, text: t }));
    }
  }
  sources.forEach((s, i) => { s.id = `S${i + 1}`; });
  return { sources, unpaginated };
}

/** Human reference for a source, e.g. "Affidavit.pdf, page 3, paragraph 2". */
export function referenceOf(s: Pick<SourceRef, "document" | "page" | "paragraph">): string {
  return `${s.document}, page ${s.page}, paragraph ${s.paragraph}`;
}
