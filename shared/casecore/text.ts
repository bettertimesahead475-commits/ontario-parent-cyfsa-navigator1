/**
 * Text normalisation for comparing quotations with extracted document text.
 *
 * Ported from FairFile casecore/text.py (fairfile-ca c0aef9c). Only differences that come from PDF or OCR extraction
 * or from typography are neutralised: ligatures, soft hyphens, words hyphenated across a line break, dash and quote
 * styles, non-breaking spaces, ellipsis glyphs. Wording, word order, internal capitals and punctuation inside a
 * quotation still have to match. Pure: no network, no model.
 */
const CHAR_MAP: Record<string, string> = {
  '\u201c': '"', '\u201d': '"', '\u201e': '"', '\u00ab': '"', '\u00bb': '"', '\u2018': "'", '\u2019': "'", '\u201a': "'",
  '\u2032': "'", '\u00a0': ' ', '\u202f': ' ', '\u2007': ' ', '\u2009': ' ', '\u2010': '-', '\u2011': '-', '\u2012': '-',
  '\u2013': '-', '\u2014': '-', '\u2015': '-', '\u2212': '-', '\u2026': '...',
};
const INVISIBLE = /\u00ad|\u200b|\u200c|\u200d|\u2060|\ufeff/g;
const LINEBREAK_HYPHEN = /([\p{L}\p{N}_])-[ \t]*\n\s*(?=[a-z])/gu;
// Spaces around the dash are left to the whitespace collapse below, which keeps this linear.
const SPACED_DASH = /-{2,}|\s-\s/g;

/** Undoes extraction artifacts; letters, case and other punctuation are kept. */
export function clean(s: string | null | undefined): string {
  let t = (s ?? '').normalize('NFKC').replace(INVISIBLE, '').replace(LINEBREAK_HYPHEN, '$1');
  let out = '';
  for (const ch of t) out += CHAR_MAP[ch] ?? ch;
  t = out.replace(SPACED_DASH, ' - ');
  return t.replace(/\s+/g, ' ').trim();
}

/** Removes any of `chars` from both ends (Python str.strip with an argument). */
export function stripChars(s: string, chars: string): string {
  let start = 0;
  let end = s.length;
  while (start < end && chars.includes(s[start])) start++;
  while (end > start && chars.includes(s[end - 1])) end--;
  return s.slice(start, end);
}

/** Comparison form: cleaned, with trailing and leading sentence punctuation removed. */
export function matchForm(s: string): string {
  return stripChars(clean(s), '.,;:').trim();
}

export function words(s: string | null | undefined): string[] {
  return (s ?? '').toLowerCase().match(/[\p{L}\p{N}_']+/gu) ?? [];
}

export const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
