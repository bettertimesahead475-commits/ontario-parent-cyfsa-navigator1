/**
 * Citation verification for legal answers. Every section, rule or case reference must exist in the verified corpus
 * in force today, and every [Sn] label must point at a source that was actually supplied.
 * Each reference is checked with the repository's checkCitations, so the rules match the legal-chat route exactly.
 * Bare "s. 74" or "section 74" is treated as a CYFSA reference, because that is how a parent will read it.
 */
import { checkCitations, type SectionRow } from '../legal-intelligence/retrieval';

export interface CitationSpan { readonly text: string; readonly start: number; readonly end: number; readonly verified: boolean }

export interface CitationReport {
  readonly verified: string[];
  readonly unverified: string[];
  readonly unknownLabels: string[];
  readonly usedLabels: string[];
  readonly spans: CitationSpan[];
}

const CASE_RE = /\b\d{4}\s+(?:SCC|ONCA|ONSC|ONCJ)\s+\d+\b|\[\d{4}\]\s+\d+\s+S\.C\.R\.\s+\d+/g;

/** A case citation must match a known one whole: "2000 SCC 4" is not "2000 SCC 48". */
function isKnownCase(citation: string, authorityCitations: readonly string[]): boolean {
  const wanted = citation.replace(/\s+/g, ' ').trim();
  return authorityCitations.some((known) => {
    const k = known.replace(/\s+/g, ' ');
    for (let i = k.indexOf(wanted); i >= 0; i = k.indexOf(wanted, i + 1)) {
      const before = k[i - 1];
      const after = k[i + wanted.length];
      if ((before === undefined || !/[\w[]/.test(before)) && (after === undefined || !/\d/.test(after))) return true;
    }
    return false;
  });
}

const PATTERNS: ReadonlyArray<{ re: RegExp; asCheck: (m: string) => string }> = [
  { re: /\b(?:CYFSA|Child,\s*Youth\s*and\s*Family\s*Services\s*Act(?:,\s*2017)?)\s*(?:(?:,\s*)?s\.?|section)\s*\d+(?:\.\d+)?(?:\s*\([a-z0-9]+\))*/gi, asCheck: (m) => m },
  { re: /\bRule\s*\d+(?:\.\d+)?(?:\s*\([a-z0-9]+\))*/gi, asCheck: (m) => m },
  { re: CASE_RE, asCheck: (m) => m },
  { re: /\b(?:ss?\.|section)\s*\d+(?:\.\d+)?(?:\s*\([a-z0-9]+\))*/gi, asCheck: (m) => `CYFSA s. ${m.replace(/^(?:ss?\.|section)\s*/i, '')}` },
];

function citationSpans(text: string, rows: readonly SectionRow[], authorityCitations: readonly string[]): CitationSpan[] {
  const spans: CitationSpan[] = [];
  const overlaps = (s: number, e: number) => spans.some((x) => s < x.end && e > x.start);
  for (const { re, asCheck } of PATTERNS) {
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) {
      const start = m.index ?? 0;
      const end = start + m[0].length;
      if (overlaps(start, end)) continue;
      const { unverified, verified } = checkCitations(asCheck(m[0]), rows, authorityCitations);
      const ok = unverified.length === 0 && verified.length > 0 && (re !== CASE_RE || isKnownCase(m[0], authorityCitations));
      spans.push({ text: m[0], start, end, verified: ok });
    }
  }
  return spans.sort((a, b) => a.start - b.start);
}

export function checkAnswerCitations(text: string, rows: readonly SectionRow[], authorityCitations: readonly string[], sourceCount: number): CitationReport {
  const spans = citationSpans(text, rows, authorityCitations);
  const labels = [...new Set([...text.matchAll(/\[S(\d{1,2})\]/g)].map((m) => Number(m[1])))];
  return {
    verified: [...new Set(spans.filter((s) => s.verified).map((s) => s.text))],
    unverified: [...new Set(spans.filter((s) => !s.verified).map((s) => s.text))],
    unknownLabels: labels.filter((n) => n < 1 || n > sourceCount).map((n) => `[S${n}]`),
    usedLabels: labels.filter((n) => n >= 1 && n <= sourceCount).map((n) => `S${n}`),
    spans,
  };
}

export const REMOVED_REFERENCE = '[reference removed: not in the verified sources]';

/** Last-resort fallback: replaces every unverified reference and unknown label, so the parent never sees them as fact. */
export function stripUnverified(text: string, report: CitationReport): string {
  let out = '';
  let pos = 0;
  for (const s of report.spans) {
    if (s.verified) continue;
    out += text.slice(pos, s.start) + REMOVED_REFERENCE;
    pos = s.end;
  }
  out += text.slice(pos);
  for (const label of report.unknownLabels) out = out.split(label).join('');
  return out;
}

export function needsRepair(report: CitationReport): boolean {
  return report.unverified.length > 0 || report.unknownLabels.length > 0;
}
