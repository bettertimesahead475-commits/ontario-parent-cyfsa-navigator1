/**
 * Verbatim quotation location for the Citation Firewall. Ported from FairFile casecore/quotes.py (c0aef9c).
 *
 * A quotation is accepted only when its words appear in the document text in the same order, with the same internal
 * capitals and punctuation. Tolerated: extraction artifacts (see text.clean), a different capital on the first letter,
 * elisions marked "..." or "[...]", short bracketed editorial changes such as "[the mother]", and a quotation that runs
 * across two consecutive paragraphs (PDF line splitting). A quotation found in a different paragraph of the same
 * document is re-pointed to where it really is ("relocated").
 */
import { clean, escapeRegExp, matchForm, stripChars } from './text';

const W = '[\\p{L}\\p{N}_]';
// Spaces around an ellipsis do not matter: each fragment is trimmed after the split.
const ELLIPSIS = /\[\s*\.\.\.\s*\]|\.\.\./g;
const BRACKET = /\[[^\]\n]{1,40}\]/;
const BRACKET_ALL = /\[[^\]\n]{1,40}\]/g;
const SPACE_HYPHEN = /([\p{L}\p{N}_])- (?=[a-z])/gu;
/** Characters allowed between the parts of an elided or altered quotation. */
export const MAX_GAP = 120;
export const MIN_RELOCATE_WORDS = 3;

function swapFirst(q: string): string {
  if (!q) return q;
  const c = q[0];
  const swapped = c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase();
  return swapped + q.slice(1);
}

const variants = (q: string): string[] => (q ? [q, swapFirst(q)] : []);

function exact(q: string, t: string): boolean {
  return variants(q).some(v => new RegExp(`(?<!${W})${escapeRegExp(v)}(?!${W})`, 'u').test(t));
}

/** Every fragment appears, in order, each within MAX_GAP characters of the previous one. */
function ordered(frags: string[], t: string): boolean {
  let pos = 0;
  for (let n = 0; n < frags.length; n++) {
    const body = n === 0 ? variants(frags[n]).map(escapeRegExp).join('|') : escapeRegExp(frags[n]);
    const rx = new RegExp(`(?<!${W})(?:${body})(?!${W})`, 'gu');
    rx.lastIndex = pos;
    const m = rx.exec(t);
    if (!m || (n > 0 && m.index - pos > MAX_GAP)) return false;
    pos = m.index + m[0].length;
  }
  return true;
}

function texts(text: string): string[] {
  const t = clean(text);
  const alt = t.replace(SPACE_HYPHEN, '$1');
  return alt === t ? [t] : [t, alt];
}

/** True when the quotation's own words are in the text (see the module comment for what is tolerated). */
export function foundIn(quote: string, text: string): boolean {
  const q = matchForm(quote);
  if (!q) return false;
  const marked = new RegExp(ELLIPSIS.source).test(q) || BRACKET.test(q);
  for (const t of texts(text)) {
    if (exact(q, t)) return true;
    if (marked) {
      const parts = q.replace(ELLIPSIS, ' [...] ').split(BRACKET_ALL);
      const frags = parts.map(f => stripChars(f, ' ,;:').trim()).filter(f => stripChars(f, ' ,;:.'));
      const wordsCount = frags.reduce((n, f) => n + f.split(/\s+/).filter(Boolean).length, 0);
      if ((frags.length >= 2 || BRACKET.test(q)) && wordsCount >= 3 && ordered(frags, t)) return true;
    }
  }
  return false;
}

function join(a: string, b: string): string {
  const left = a.trimEnd();
  if (left.endsWith('-') && /^[a-z]/.test(b)) return left.slice(0, -1) + b;
  return `${left} ${b}`;
}

export type LocateStatus = 'verified' | 'verified_span' | 'relocated' | 'relocated_span';
export interface Located { status: LocateStatus; idx: number[]; alternatives: number }

/**
 * Finds a quotation in one document's ordered paragraphs. `cited` is the index of the cited paragraph (-1 if unknown).
 * Returns null when the words are not in the document.
 */
export function locate(quote: string, paras: { text: string }[], cited: number): Located | null {
  const n = paras.length;
  const txt = paras.map(p => p.text || '');
  if (cited >= 0 && cited < n) {
    if (foundIn(quote, txt[cited])) return { status: 'verified', idx: [cited], alternatives: 0 };
    for (const [a, b] of [[cited - 1, cited], [cited, cited + 1]]) {
      const other = b === cited ? a : b;
      if (a >= 0 && b < n && !foundIn(quote, txt[other]) && foundIn(quote, join(txt[a], txt[b]))) {
        return { status: 'verified_span', idx: [a, b], alternatives: 0 };
      }
    }
  }
  if (matchForm(quote).split(/\s+/).filter(Boolean).length < MIN_RELOCATE_WORDS) return null;
  const distance = (i: number) => (cited >= 0 ? Math.abs(i - cited) : i);
  const hits = txt.map((_, i) => i).filter(i => i !== cited && foundIn(quote, txt[i]));
  if (hits.length) {
    const best = hits.reduce((x, y) => (distance(y) < distance(x) ? y : x), hits[0]);
    return { status: 'relocated', idx: [best], alternatives: hits.length - 1 };
  }
  const spans: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    if (!foundIn(quote, txt[i]) && !foundIn(quote, txt[i + 1]) && foundIn(quote, join(txt[i], txt[i + 1]))) spans.push(i);
  }
  if (spans.length) {
    const best = spans.reduce((x, y) => (distance(y) < distance(x) ? y : x), spans[0]);
    return { status: 'relocated_span', idx: [best, best + 1], alternatives: spans.length - 1 };
  }
  return null;
}

/** Longest common substring of a and b: [start in a, start in b, length]. */
function longestCommon(a: string, b: string): [number, number, number] {
  let best: [number, number, number] = [0, 0, 0];
  let prev = new Uint16Array(b.length + 1);
  let cur = new Uint16Array(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      if (a[i - 1] === b[j - 1]) {
        const v = prev[j - 1] + 1;
        cur[j] = v;
        if (v > best[2]) best = [i - v, j - v, v];
      } else {
        cur[j] = 0;
      }
    }
    [prev, cur] = [cur, prev];
    cur.fill(0);
  }
  return best;
}

/** The paragraph whose wording is closest to a quotation that was not found: index, matching excerpt, ratio. */
export function closest(quote: string, paras: { text: string }[], limit = 200): { index: number; excerpt: string; ratio: number } {
  const q = clean(quote).toLowerCase().slice(0, 300);
  let out = { index: -1, excerpt: '', ratio: 0 };
  paras.forEach((p, i) => {
    const t = clean(p.text || '').slice(0, 4000);
    const [, bStart, size] = longestCommon(q, t.toLowerCase());
    const ratio = size / Math.max(q.length, 1);
    if (ratio > out.ratio) {
      const start = Math.max(0, bStart - 40);
      out = { index: i, excerpt: t.slice(start, start + limit).trim(), ratio };
    }
  });
  return out;
}
