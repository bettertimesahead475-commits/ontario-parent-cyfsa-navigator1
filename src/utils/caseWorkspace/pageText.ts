/**
 * Page-level text from the extraction. The extractor marks every page as "[Page N]" on its own line,
 * with pages separated by a blank line. Splitting on those markers gives each page its own text, so a
 * finding can be cited to the page it came from.
 */
export interface PageText {
  page: number;
  text: string;
}

const MARKER = /^\[Page (\d+)\]\n/m;

/** Splits extracted text into pages. Returns [] when there are no page markers (page is then unknown). */
export function splitPageText(extracted: string): PageText[] {
  if (!extracted || !MARKER.test(extracted)) return [];
  const pieces = extracted.split(/^(?=\[Page \d+\]\n)/m).filter(p => p.length > 0);
  const pages: PageText[] = [];
  for (const piece of pieces) {
    const m = /^\[Page (\d+)\]\n([\s\S]*)$/.exec(piece);
    if (!m) continue;
    let end = m[2].length;
    while (end > 0 && m[2][end - 1] === "\n") end--;
    pages.push({ page: Number(m[1]), text: m[2].slice(0, end) });
  }
  return pages;
}

/** The page a quotation is on, when the quotation appears on exactly one page. Otherwise null. */
export function pageOfQuote(pages: PageText[], quote: string): number | null {
  const needle = quote.replace(/\s+/g, " ").trim().toLowerCase();
  if (!needle) return null;
  const hits = pages.filter(p => p.text.replace(/\s+/g, " ").toLowerCase().includes(needle));
  return hits.length === 1 ? hits[0].page : null;
}
