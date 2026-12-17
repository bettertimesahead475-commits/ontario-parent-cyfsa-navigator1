/**
 * Date recognition and date support for findings. Ported from FairFile casecore/dates.py (c0aef9c).
 *
 * A dated finding is supported when every date it states is written in the cited passage itself, or in the heading or
 * date line that the cited passage sits under (for example a dated letter heading followed by the paragraphs that
 * describe it), or when the passage gives the day and month and the year is fixed by that same context.
 */
import { clean } from './text';

const MONTH_NAMES: string[][] = [
  ['january', 'jan', 'janvier', 'janv'], ['february', 'feb', 'février', 'fevrier', 'févr', 'fevr'], ['march', 'mar', 'mars'],
  ['april', 'apr', 'avril', 'avr'], ['may', 'mai'], ['june', 'jun', 'juin'], ['july', 'jul', 'juillet', 'juil'],
  ['august', 'aug', 'août', 'aout'], ['september', 'sep', 'sept', 'septembre'], ['october', 'oct', 'octobre'],
  ['november', 'nov', 'novembre'], ['december', 'dec', 'décembre', 'decembre', 'déc'],
];
export const MONTHS: Record<string, number> = Object.fromEntries(MONTH_NAMES.flatMap((names, i) => names.map(n => [n, i + 1])));
const MN = Object.keys(MONTHS).sort((a, b) => b.length - a.length).join('|');
const ORD = '(?:st|nd|rd|th|er|e)?';

type Kind = 'ymd' | 'mdy' | 'dmy';
const FULL: [RegExp, Kind][] = [
  [/\b(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\b/g, 'ymd'],
  [new RegExp(`\\b(${MN})\\.?\\s+(\\d{1,2})${ORD},?\\s+(\\d{4})\\b`, 'gi'), 'mdy'],
  [new RegExp(`\\b(\\d{1,2})${ORD}(?:\\s+day\\s+of)?\\s+(${MN})\\.?,?\\s+(\\d{4})\\b`, 'gi'), 'dmy'],
  [new RegExp(`\\b(\\d{1,2})-(${MN})-(\\d{2,4})\\b`, 'gi'), 'dmy'],
];
/** 15/09/2024 or 09/15/2024: day and month order is ambiguous. */
const NUMERIC = /\b(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})\b/g;
const PARTIAL: [RegExp, 'md' | 'dm'][] = [
  [new RegExp(`\\b(${MN})\\.?\\s+(\\d{1,2})${ORD}\\b(?!,?\\s+\\d{4})`, 'gi'), 'md'],
  [new RegExp(`\\b(\\d{1,2})${ORD}\\s+(${MN})\\b(?!\\.?,?\\s+\\d{4})`, 'gi'), 'dm'],
];
const YEAR = /\b(19[5-9]\d|20[0-4]\d)\b/g;

function iso(y: number, m: number, d: number): string | null {
  if (y < 100) y += 2000;
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/**
 * Full calendar dates written in a text, as ISO strings. With ambiguous=true a numeric date such as 03/04/2025 yields
 * both readings (for searching a source); with ambiguous=false only certain readings are returned (for claims).
 */
export function datesIn(text: string, ambiguous = true): Set<string> {
  const t = clean(text);
  const out = new Set<string>();
  for (const [rx, kind] of FULL) {
    for (const m of t.matchAll(rx)) {
      const [a, b, c] = [m[1], m[2], m[3]];
      let y: number; let mo: number | undefined; let d: number;
      if (kind === 'ymd') { y = +a; mo = +b; d = +c; }
      else if (kind === 'mdy') { y = +c; mo = MONTHS[a.toLowerCase()]; d = +b; }
      else { y = +c; mo = MONTHS[b.toLowerCase()]; d = +a; }
      if (!mo) continue;
      const v = iso(y, mo, d);
      if (v) out.add(v);
    }
  }
  for (const m of t.matchAll(NUMERIC)) {
    const a = +m[1]; const b = +m[2]; const y = +m[3];
    const readings = new Set([iso(y, b, a), iso(y, a, b)].filter((r): r is string => !!r));
    if (readings.size === 1 || ambiguous) readings.forEach(r => out.add(r));
  }
  return out;
}

/** (month, day) pairs written without a year, e.g. "on September 15" or "15 septembre", as "m-d" keys. */
export function partialDates(text: string): Set<string> {
  const t = clean(text);
  const out = new Set<string>();
  for (const [rx, kind] of PARTIAL) {
    for (const m of t.matchAll(rx)) {
      const mo = kind === 'md' ? MONTHS[m[1].toLowerCase()] : MONTHS[m[2].toLowerCase()];
      const d = kind === 'md' ? +m[2] : +m[1];
      if (mo && d >= 1 && d <= 31) out.add(`${mo}-${d}`);
    }
  }
  return out;
}

export function yearsIn(text: string): Set<number> {
  return new Set([...clean(text).matchAll(YEAR)].map(m => +m[1]));
}

/** Paragraphs to look back for the heading or date line a passage sits under. */
export const CONTEXT_WINDOW = 4;

export interface DatedParagraph { text: string; page?: number | null }

const union = <T>(sets: Set<T>[]) => sets.reduce((acc, s) => { s.forEach(v => acc.add(v)); return acc; }, new Set<T>());

/**
 * The nearest preceding paragraph (within `window`, at most one page back) that carries a full date: the heading or
 * date line the cited passage belongs to. Returns its index or null.
 */
export function contextFor(paras: DatedParagraph[], idx: number, window = CONTEXT_WINDOW): number | null {
  if (!(idx >= 0 && idx < paras.length)) return null;
  const page = paras[idx].page || 0;
  for (let j = idx - 1; j > Math.max(-1, idx - 1 - window); j--) {
    const p = paras[j];
    if (page && p.page && page - p.page > 1) break;
    if (datesIn(p.text || '').size) return j;
  }
  return null;
}

export interface DateSupport { ok: boolean; context: number[]; missing: Set<string> }

/** Checks the dates a finding states against its cited paragraphs (indexes into one document's paragraphs). */
export function support(claimDates: Set<string>, citedIdx: number[], paras: DatedParagraph[]): DateSupport {
  const inRange = (i: number) => i >= 0 && i < paras.length;
  const texts = citedIdx.filter(inRange).map(i => paras[i].text || '');
  const have = union(texts.map(t => datesIn(t)));
  const parts = union(texts.map(partialDates));
  const years = union(texts.map(yearsIn));
  const ctx: number[] = [];
  for (const i of citedIdx) {
    if (inRange(i) && datesIn(paras[i].text || '').size) continue; // a passage with its own date is its own entry
    const j = contextFor(paras, i);
    if (j !== null && !ctx.includes(j) && !citedIdx.includes(j)) ctx.push(j);
  }
  const ctxYears = union([years, ...ctx.map(j => yearsIn(paras[j].text || ''))]);
  const missing = new Set<string>();
  const used = new Set<number>();
  for (const d of claimDates) {
    const y = +d.slice(0, 4); const m = +d.slice(5, 7); const day = +d.slice(8, 10);
    if (have.has(d)) continue;
    if (parts.has(`${m}-${day}`) && ctxYears.has(y)) {
      ctx.filter(j => yearsIn(paras[j].text || '').has(y)).forEach(j => used.add(j));
      continue;
    }
    const hit = ctx.filter(j => datesIn(paras[j].text || '').has(d));
    if (hit.length) { hit.forEach(j => used.add(j)); continue; }
    missing.add(d);
  }
  return { ok: missing.size === 0, context: [...used].sort((a, b) => a - b), missing };
}

const EN = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** "2026-02-20" as "February 20, 2026". */
export function human(isoDate: string): string {
  const y = +isoDate.slice(0, 4); const m = +isoDate.slice(5, 7); const d = +isoDate.slice(8, 10);
  return `${EN[m - 1]} ${d}, ${y}`;
}
