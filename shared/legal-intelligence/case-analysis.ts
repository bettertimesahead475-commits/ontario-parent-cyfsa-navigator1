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

export interface ContradictionCandidate {
  left: string;
  right: string;
  eventDate: string;
  reason: string;
}

const CONTRADICTABLE: ReadonlySet<FindingLabel> = new Set<FindingLabel>(['ORIGINAL_EVIDENCE', 'ALLEGATION', 'DISPUTED_STATEMENT']);

/**
 * Candidate contradictions: two findings about the same event date, from different documents, with different
 * wording, where each is evidence, an allegation or a disputed statement. Judicial findings and analyzer
 * assertions are excluded, so the output is only between accounts of the record.
 */
export function detectContradictions(findings: readonly CaseFinding[]): ContradictionCandidate[] {
  const byDate = new Map<string, CaseFinding[]>();
  for (const f of findings) {
    if (!f.eventDate || !CONTRADICTABLE.has(f.label)) continue;
    const list = byDate.get(f.eventDate) ?? [];
    list.push(f);
    byDate.set(f.eventDate, list);
  }
  const out: ContradictionCandidate[] = [];
  for (const [eventDate, group] of byDate) {
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        const a = group[i];
        const b = group[j];
        if (!a.documentId || !b.documentId || a.documentId === b.documentId) continue;
        if (a.summary.trim() === b.summary.trim()) continue;
        out.push({
          left: a.id,
          right: b.id,
          eventDate,
          reason: 'Same event date, different documents, different wording. Check against the documents before relying on either.',
        });
        if (out.length >= 100) return out;
      }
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
