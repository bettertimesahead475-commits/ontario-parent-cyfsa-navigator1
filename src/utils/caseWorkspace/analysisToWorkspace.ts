/**
 * Turns a completed analyzer report (Basic Review or Forensic Deep Scan) into workspace items.
 *
 * Pure and offline: no model call, no network. It reuses the analyzer's own output and the
 * document text already extracted for that analysis. Rules:
 *  - a red flag becomes an item only when its quotation is found verbatim in the source text;
 *    otherwise it is counted as skipped and never stored as evidence;
 *  - page and paragraph come from the analyzer's own locator and location text, not guessed;
 *  - dates, parties and court file numbers are stored only when they appear verbatim in the text;
 *  - analyzer assertions without a verbatim passage are stored as ANALYZER_ASSERTION, never as
 *    verified facts;
 *  - each item has a stable identity fingerprint so re-running an analysis cannot duplicate it.
 */
import { containsQuoteOnWordBoundaries } from '../../../shared/quoteVerification';

export type WorkspaceItemKind =
  | 'RIGHTS_CONCERN'
  | 'PROCEDURAL_CONCERN'
  | 'ALLEGATION'
  | 'EVENT'
  | 'PARTY'
  | 'COURT_FILE_NUMBER'
  | 'LEGAL_CHECK'
  | 'DISPUTED_STATEMENT'
  | 'EVIDENCE_GAP'
  | 'EVIDENCE_TO_GATHER'
  | 'QUESTION_FOR_LAWYER'
  | 'SUGGESTED_ACTION';

export type Verification = 'VERBATIM_IN_DOCUMENT' | 'ANALYZER_ASSERTION';

export interface SourceLocation {
  page: number | null;
  paragraph: number | null;
  startOffset: number | null;
  endOffset: number | null;
}

export interface WorkspaceItem {
  kind: WorkspaceItemKind;
  title: string;
  description: string;
  /** Exact passage from the document, present only when verified verbatim. */
  quote: string | null;
  verification: Verification;
  date: string | null;
  location: SourceLocation;
  legalReference: string | null;
  suggestedAction: string | null;
  /** Analyzer severity, kept for ordering only. Never displayed to the parent as a score. */
  analyzerSeverity: string | null;
  analysisMode: 'basic' | 'deep';
  analysisId: string;
  documentId: string;
  /** Identity of the point: same point in another analysis of the same document gets the same value. */
  fingerprint: string;
  /** Hash of the wording. Same fingerprint with different wording is a conflict, not a silent overwrite. */
  contentHash: string;
}

export interface SourceDocument {
  documentId: string;
  /** Extracted text of the document that the analysis read. */
  text: string;
}

export interface MappingResult {
  items: WorkspaceItem[];
  skipped: { reason: string; count: number }[];
}

type Loose = Record<string, any>;

/** FNV-1a 32-bit over a string: deterministic in browsers and Workers without async crypto. */
export function stableHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

export function normalizeForIdentity(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** "Page 3, paragraph 6" -> { page: 3, paragraph: 6 }. Missing parts stay null. */
export function parseLocation(locationText: unknown): { page: number | null; paragraph: number | null } {
  const source = text(locationText);
  const page = /page\s+(\d+)/i.exec(source);
  const paragraph = /paragraph\s+(\d+)/i.exec(source);
  return { page: page ? Number(page[1]) : null, paragraph: paragraph ? Number(paragraph[1]) : null };
}

/** Identity of a point: the same point in another analysis of the same document gets the same value. */
export function identityFingerprint(item: Pick<WorkspaceItem, 'kind' | 'title' | 'quote' | 'description' | 'documentId'>): string {
  return stableHash([item.kind, item.title, item.quote ?? item.description, item.documentId].map(normalizeForIdentity).join('|'));
}

/** Hash of the wording. The same identity with a different hash is a conflict, never an overwrite. */
export function contentHashOf(item: Pick<WorkspaceItem, 'description' | 'suggestedAction' | 'legalReference' | 'date'>): string {
  return stableHash([item.description, item.suggestedAction ?? '', item.legalReference ?? '', item.date ?? ''].map(normalizeForIdentity).join('|'));
}

function makeItem(input: Omit<WorkspaceItem, 'fingerprint' | 'contentHash'>): WorkspaceItem {
  return { ...input, fingerprint: identityFingerprint(input), contentHash: contentHashOf(input) };
}

const LOCATION_FREE: SourceLocation = { page: null, paragraph: null, startOffset: null, endOffset: null };

export function mapAnalysisToWorkspace(report: Loose, source: SourceDocument, analysis: { id: string; mode: 'basic' | 'deep' }): MappingResult {
  const items: WorkspaceItem[] = [];
  const skipped: Record<string, number> = {};
  const skip = (reason: string) => { skipped[reason] = (skipped[reason] ?? 0) + 1; };
  const base = { analysisMode: analysis.mode, analysisId: analysis.id, documentId: source.documentId };
  const haystack = source.text;

  // 1. Red flags: the core rights and procedure points. Each needs a verbatim quotation in the document.
  for (const flag of Array.isArray(report.redFlags) ? report.redFlags : []) {
    const quote = text(flag?.phraseDetected);
    if (!quote) { skip('red_flag_without_quote'); continue; }
    if (!containsQuoteOnWordBoundaries(haystack, quote)) { skip('red_flag_quote_not_in_document'); continue; }
    const loc = parseLocation(flag.locationInDocument);
    const quoteLoc = flag.quoteLocation ?? {};
    const category = text(flag.category).toLowerCase();
    const kind: WorkspaceItemKind = /procedur/.test(category) ? 'PROCEDURAL_CONCERN'
      : /rights|omission/.test(category) ? 'RIGHTS_CONCERN'
        : /unsupported|allegation/.test(category) ? 'ALLEGATION'
          : /hearsay|second/.test(category) ? 'DISPUTED_STATEMENT'
            : 'LEGAL_CHECK';
    items.push(makeItem({
      ...base,
      kind,
      title: text(flag.category) || 'Point from the document',
      description: text(flag.explanation),
      quote,
      verification: 'VERBATIM_IN_DOCUMENT',
      date: null,
      location: {
        page: loc.page ?? (typeof quoteLoc.page === 'number' ? quoteLoc.page : null),
        paragraph: loc.paragraph,
        startOffset: typeof quoteLoc.startOffset === 'number' ? quoteLoc.startOffset : null,
        endOffset: typeof quoteLoc.endOffset === 'number' ? quoteLoc.endOffset : null,
      },
      legalReference: text(flag.legalReference) || null,
      suggestedAction: text(flag.parentActionStep) || null,
      analyzerSeverity: text(flag.severity) || null,
    }));
    if (text(flag.verifyRequirement)) {
      items.push(makeItem({ ...base, kind: 'EVIDENCE_TO_GATHER', title: 'Record to check', description: text(flag.verifyRequirement),
        quote: null, verification: 'ANALYZER_ASSERTION', date: null, location: LOCATION_FREE, legalReference: null,
        suggestedAction: null, analyzerSeverity: null }));
    }
  }

  // 2. Chronology: the analyzer's own dated events. The event wording is a summary, so it is never called verified.
  for (const entry of Array.isArray(report.chronology) ? report.chronology : []) {
    const date = text(entry?.date);
    const event = text(entry?.event);
    if (!event) { skip('chronology_without_event'); continue; }
    const loc = parseLocation(entry.locationInDocument);
    items.push(makeItem({ ...base, kind: 'EVENT', title: date || 'Date not stated', description: event,
      quote: null, verification: 'ANALYZER_ASSERTION', date: date || null,
      location: { ...LOCATION_FREE, page: loc.page, paragraph: loc.paragraph }, legalReference: null, suggestedAction: null, analyzerSeverity: null }));
  }

  // 3. Threshold and timeline checks: legal tests the analyzer applied. Presented as checks, not conclusions.
  for (const check of Array.isArray(report.thresholdAnalysis) ? report.thresholdAnalysis : []) {
    const title = text(check?.thresholdChecked);
    if (!title) { skip('threshold_without_name'); continue; }
    items.push(makeItem({ ...base, kind: 'LEGAL_CHECK', title, description: text(check.reasoning) || `Result: ${text(check.isMet) || 'not stated'}`,
      quote: null, verification: 'ANALYZER_ASSERTION', date: null, location: LOCATION_FREE, legalReference: title, suggestedAction: null, analyzerSeverity: null }));
  }
  for (const check of Array.isArray(report.proceduralTimelineViolations) ? report.proceduralTimelineViolations : []) {
    const title = text(check?.timelineRule);
    if (!title) { skip('timeline_without_rule'); continue; }
    items.push(makeItem({ ...base, kind: 'LEGAL_CHECK', title, description: text(check.evaluation) || text(check.documentAssertion),
      quote: null, verification: 'ANALYZER_ASSERTION', date: null, location: LOCATION_FREE, legalReference: title, suggestedAction: null, analyzerSeverity: null }));
  }

  // 4. Parties, file number and hearing date: stored only when the text says them verbatim.
  const meta = report.metadata && typeof report.metadata === 'object' ? report.metadata : {};
  const verbatimField = (kind: WorkspaceItemKind, label: string, value: unknown) => {
    const v = text(value);
    if (!v) return;
    if (!containsQuoteOnWordBoundaries(haystack, v)) { skip(`${label}_not_in_document`); return; }
    items.push(makeItem({ ...base, kind, title: label, description: v, quote: v, verification: 'VERBATIM_IN_DOCUMENT', date: null,
      location: LOCATION_FREE, legalReference: null, suggestedAction: null, analyzerSeverity: null }));
  };
  verbatimField('COURT_FILE_NUMBER', 'Court file number', meta.fileNumber);
  verbatimField('PARTY', 'Applicant', meta.applicantName);
  verbatimField('PARTY', 'Respondent', meta.respondentName);
  verbatimField('PARTY', 'Child', meta.childNames);
  if (text(meta.hearingDate)) {
    const hearing = text(meta.hearingDate);
    if (containsQuoteOnWordBoundaries(haystack, hearing)) {
      items.push(makeItem({ ...base, kind: 'EVENT', title: 'Hearing date', description: hearing, quote: hearing, verification: 'VERBATIM_IN_DOCUMENT',
        date: hearing, location: LOCATION_FREE, legalReference: null, suggestedAction: null, analyzerSeverity: null }));
    } else skip('hearing_date_not_in_document');
  }

  // 5. Questions, gaps, evidence and steps: the analyzer's own lists. Each is one item.
  const lists: [WorkspaceItemKind, unknown[]][] = [
    ['QUESTION_FOR_LAWYER', Array.isArray(report.whatToAskALawyer) ? report.whatToAskALawyer : []],
    ['EVIDENCE_GAP', Array.isArray(report.whatIsMissing) ? report.whatIsMissing : []],
    ['EVIDENCE_TO_GATHER', Array.isArray(report.missingEvidence) ? report.missingEvidence : []],
    ['SUGGESTED_ACTION', Array.isArray(report.whatToVerify) ? report.whatToVerify : []],
  ];
  for (const [kind, entries] of lists) {
    for (const entry of entries) {
      const description = text(entry);
      if (!description) continue;
      items.push(makeItem({ ...base, kind, title: kind === 'QUESTION_FOR_LAWYER' ? 'Question for your lawyer' : 'Item to check',
        description, quote: null, verification: 'ANALYZER_ASSERTION', date: null, location: LOCATION_FREE,
        legalReference: null, suggestedAction: null, analyzerSeverity: null }));
    }
  }

  return {
    items,
    skipped: Object.entries(skipped).map(([reason, count]) => ({ reason, count })),
  };
}

/** Drops repeats inside one analysis (the same point listed twice by the analyzer). */
export function dedupeWithinAnalysis(items: WorkspaceItem[]): WorkspaceItem[] {
  const seen = new Set<string>();
  return items.filter(item => {
    const key = `${item.fingerprint}|${item.contentHash}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
