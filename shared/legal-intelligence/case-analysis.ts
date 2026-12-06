/**
 * Pure case-analysis logic for the legal assistant: provenance labels for the final assessment, candidate
 * contradictions across documents, and a plan for targeted reanalysis. No I/O. Everything here is advisory:
 * a contradiction is a candidate for a human to check, never a finding.
 */
import type { CaseFinding, FindingLabel } from './chat-service';

/** Basis values used by the final case assessment (src/utils/caseWorkspace/caseAssessment.ts). */
export type AssessmentBasis = 'allegation' | 'verified' | 'disputed' | 'judicial' | 'legal_concern' | 'analysis';

export function labelFromBasis(basis: string): FindingLabel {
  switch (basis) {
    case 'allegation':
      return 'ALLEGATION';
    case 'verified':
      return 'ORIGINAL_EVIDENCE';
    case 'disputed':
      return 'DISPUTED_STATEMENT';
    case 'judicial':
      return 'JUDICIAL_FINDING';
    default:
      // legal_concern and analysis are analyzer reasoning, never presented as fact.
      return 'AI_INTERPRETATION';
  }
}

export interface AssessmentPointInput {
  text?: unknown;
  basis?: unknown;
  sources?: unknown;
  quote?: unknown;
}

const MAX_SUMMARY_CHARS = 500;

/**
 * Flattens a saved final assessment (category -> points) into labelled findings.
 * Points with an unknown shape are skipped, so a malformed saved report cannot break the chat.
 */
export function flattenAssessment(sections: unknown, maxFindings = 200): CaseFinding[] {
  if (!sections || typeof sections !== 'object' || Array.isArray(sections)) return [];
  const out: CaseFinding[] = [];
  let index = 0;
  for (const [category, points] of Object.entries(sections as Record<string, unknown>)) {
    if (!Array.isArray(points)) continue;
    for (const raw of points as AssessmentPointInput[]) {
      if (out.length >= maxFindings) return out;
      if (!raw || typeof raw.text !== 'string') continue;
      const sources = Array.isArray(raw.sources) ? raw.sources.filter((x): x is string => typeof x === 'string').slice(0, 10) : [];
      index += 1;
      out.push({
        id: `assessment-${category}-${index}`,
        summary: `[${category}] ${raw.text}`.slice(0, MAX_SUMMARY_CHARS),
        label: labelFromBasis(typeof raw.basis === 'string' ? raw.basis : ''),
        analysisMode: null,
        documentId: sources.length ? sources[0] : null,
        pageNumber: null,
        quote: typeof raw.quote === 'string' ? raw.quote.slice(0, 2000) : null,
        eventDate: null,
        origin: 'final_assessment',
      });
    }
  }
  return out;
}

export type ConflictSlot = 'date' | 'time' | 'location' | 'participant' | 'polarity';

export interface ContradictionConflict {
  slot: ConflictSlot;
  leftValue: string;
  rightValue: string;
}

/**
 * A candidate for human review. It is never a finding: it names the conflicting values, the documents and
 * pages they come from, and the statement text, so a person can check the source.
 */
export interface ContradictionCandidate {
  id: string;
  left: string;
  right: string;
  status: 'CANDIDATE_REQUIRES_REVIEW';
  conflicts: ContradictionConflict[];
  leftStatement: string;
  rightStatement: string;
  leftDocumentId: string | null;
  rightDocumentId: string | null;
  leftPage: number | null;
  rightPage: number | null;
  alternativeExplanations: string[];
}

const CONTRADICTABLE: ReadonlySet<FindingLabel> = new Set<FindingLabel>(['ORIGINAL_EVIDENCE', 'ALLEGATION', 'DISPUTED_STATEMENT']);
const MAX_CANDIDATES = 100;
const MIN_TOPIC_OVERLAP = 0.3;

const MONTHS: Record<string, string> = {
  january: '01', february: '02', march: '03', april: '04', may: '05', june: '06',
  july: '07', august: '08', september: '09', october: '10', november: '11', december: '12',
};
const ISO_DATE = /\b(\d{4})-(\d{2})-(\d{2})\b/g;
const WRITTEN_DATE = /\b(January|February|March|April|May|June|July|August|September|October|November|December) (\d{1,2}),? (\d{4})\b/gi;
const TIME = /\b([01]?\d|2[0-3]):([0-5]\d)\b/g;
const LOCATION = /\b(?:at|in) ((?:[A-Z][\w'-]+)(?: [A-Z][\w'-]+){0,3})/g;
const PARTICIPANT = /\b(?:with|by) ((?:Mr|Ms|Mrs|Dr)\. [A-Z][a-z]+|[A-Z][a-z]+(?: [A-Z][a-z]+)?)/g;
const NEGATION = /\b(?:not|no|never|without|didn't|did not|wasn't|was not|weren't|were not|cannot|can't|unable)\b/i;
const STOPWORDS: ReadonlySet<string> = new Set([
  'that', 'this', 'with', 'from', 'were', 'was', 'have', 'been', 'their', 'there', 'which', 'would', 'about', 'after',
  'before', 'when', 'then', 'they', 'them', 'into', 'also', 'said', 'told', 'parent', 'worker',
]);

function allMatches(re: RegExp, text: string): string[] {
  return Array.from(text.matchAll(re), (m) => m[0]);
}

/** Dates as YYYY-MM-DD. Only explicit calendar dates are read; nothing is inferred. */
function datesIn(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(ISO_DATE)) out.add(m[0]);
  for (const m of text.matchAll(WRITTEN_DATE)) out.add(`${m[3]}-${MONTHS[m[1].toLowerCase()]}-${m[2].padStart(2, '0')}`);
  return out;
}

function slotValues(text: string) {
  const participants = new Set<string>();
  for (const m of text.matchAll(PARTICIPANT)) participants.add(m[1].toLowerCase());
  const locations = new Set<string>();
  for (const m of text.matchAll(LOCATION)) locations.add(m[1].toLowerCase());
  return {
    dates: datesIn(text),
    times: new Set(allMatches(TIME, text)),
    locations,
    participants,
    negated: NEGATION.test(text),
  };
}

/** Content words with dates and times removed, so the topic is compared, not the values being tested. */
function topicTokens(text: string): Set<string> {
  const cleaned = text.replace(ISO_DATE, ' ').replace(WRITTEN_DATE, ' ').replace(TIME, ' ').toLowerCase();
  const out = new Set<string>();
  for (const w of cleaned.match(/[a-z]{4,}/g) ?? []) if (!STOPWORDS.has(w)) out.add(w);
  return out;
}

function overlap(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const w of a) if (b.has(w)) shared++;
  return shared / (a.size + b.size - shared);
}

const disjoint = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => a.size > 0 && b.size > 0 && [...a].every((x) => !b.has(x));

/**
 * Candidate contradictions between accounts of the record. Wording alone is not a contradiction. A pair is a
 * candidate only when both statements are about the same topic (shared content words) and at least one slot
 * conflicts: an explicit date, a time, a location, a named participant, or opposite polarity (a denial against an
 * assertion). Judicial findings and analyzer assertions are excluded. Each candidate lists the values in conflict,
 * so a human can check them against the documents.
 */
export function detectContradictions(findings: readonly CaseFinding[]): ContradictionCandidate[] {
  const eligible = findings.filter((f) => CONTRADICTABLE.has(f.label) && f.documentId);
  const prepared = eligible.map((f) => {
    const text = f.quote ?? f.summary;
    return { f, text, slots: slotValues(text), topic: topicTokens(text) };
  });
  const out: ContradictionCandidate[] = [];
  for (let i = 0; i < prepared.length; i++) {
    for (let j = i + 1; j < prepared.length; j++) {
      const a = prepared[i];
      const b = prepared[j];
      if (a.f.documentId === b.f.documentId) continue;
      if (overlap(a.topic, b.topic) < MIN_TOPIC_OVERLAP) continue;
      const conflicts: ContradictionConflict[] = [];
      if (disjoint(a.slots.dates, b.slots.dates)) conflicts.push({ slot: 'date', leftValue: [...a.slots.dates].join(', '), rightValue: [...b.slots.dates].join(', ') });
      if (disjoint(a.slots.times, b.slots.times)) conflicts.push({ slot: 'time', leftValue: [...a.slots.times].join(', '), rightValue: [...b.slots.times].join(', ') });
      if (disjoint(a.slots.locations, b.slots.locations)) conflicts.push({ slot: 'location', leftValue: [...a.slots.locations].join(', '), rightValue: [...b.slots.locations].join(', ') });
      if (disjoint(a.slots.participants, b.slots.participants)) conflicts.push({ slot: 'participant', leftValue: [...a.slots.participants].join(', '), rightValue: [...b.slots.participants].join(', ') });
      if (a.slots.negated !== b.slots.negated) conflicts.push({ slot: 'polarity', leftValue: a.slots.negated ? 'denied' : 'asserted', rightValue: b.slots.negated ? 'denied' : 'asserted' });
      if (conflicts.length === 0) continue;

      const alternatives = [
        'The statements may be recorded or summarised inaccurately.',
        'The two accounts may describe different occasions that share the same topic.',
        'Topic matching is word-based, so the pair may not be about the same event.',
      ];
      out.push({
        id: `CC-${a.f.id}|${b.f.id}`,
        left: a.f.id,
        right: b.f.id,
        status: 'CANDIDATE_REQUIRES_REVIEW',
        conflicts,
        leftStatement: a.text,
        rightStatement: b.text,
        leftDocumentId: a.f.documentId,
        rightDocumentId: b.f.documentId,
        leftPage: a.f.pageNumber,
        rightPage: b.f.pageNumber,
        alternativeExplanations: alternatives,
      });
      if (out.length >= MAX_CANDIDATES) return out;
    }
  }
  return out;
}

export interface ReanalysisDocument {
  id: string;
  deleted: boolean;
  hasText: boolean;
  ownerAccountId: string;
}

export type ReanalysisPlan =
  | { ok: true; documentId: string; costNotice: string }
  | { ok: false; reason: 'NOT_FOUND' | 'DELETED' | 'NO_TEXT' | 'NOT_OWNER' };

/**
 * Validates a request to reanalyse one document. It returns a plan and performs no analysis, because the
 * analyzer is a paid call and must run through the existing entitlement and credit path, after the customer
 * confirms. Only the caller's own, live, text-bearing document can be planned.
 */
export function planTargetedReanalysis(doc: ReanalysisDocument | null, callerAccountId: string): ReanalysisPlan {
  if (!doc) return { ok: false, reason: 'NOT_FOUND' };
  if (doc.ownerAccountId !== callerAccountId) return { ok: false, reason: 'NOT_OWNER' };
  if (doc.deleted) return { ok: false, reason: 'DELETED' };
  if (!doc.hasText) return { ok: false, reason: 'NO_TEXT' };
  return {
    ok: true,
    documentId: doc.id,
    costNotice: 'Reanalysis uses the paid analyzer. It runs only after the customer confirms and the existing credit check passes.',
  };
}
