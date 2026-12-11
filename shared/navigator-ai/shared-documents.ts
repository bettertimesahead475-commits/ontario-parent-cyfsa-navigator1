/**
 * Case Workspace documents the parent chose to share with Navigator for this turn.
 *
 * The live Case Workspace keeps documents and Analyzer reports in the parent's own browser. When the parent ticks a
 * document, the browser sends its extracted text and notes from its saved analysis with each message. Nothing is
 * analyzed again (no credit is used) and nothing here is stored: it is read for this one reply, as untrusted evidence.
 * The case itself is still checked on the server: a shared document is accepted only with a case the caller owns.
 */
import type { CaseFinding, CaseSnapshot } from '../legal-intelligence/chat-service';

export const MAX_SHARED_DOCUMENTS = 6;
export const MAX_SHARED_NAME_CHARS = 240;
export const MAX_SHARED_TEXT_CHARS = 90_000;
export const MAX_SHARED_NOTES = 12;
export const MAX_SHARED_NOTE_CHARS = 600;

export interface SharedDocument {
  readonly name: string;
  readonly text: string;
  readonly analysisNotes: readonly string[];
}

const record = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** The validated list, or an error message. Totals across all documents are bounded, not only each one. */
export function parseSharedDocuments(raw: unknown): SharedDocument[] | string {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > MAX_SHARED_DOCUMENTS) return `case_documents must be a list of at most ${MAX_SHARED_DOCUMENTS} documents.`;
  const out: SharedDocument[] = [];
  let total = 0;
  for (const d of raw) {
    if (!record(d) || typeof d.name !== 'string' || !d.name.trim() || d.name.length > MAX_SHARED_NAME_CHARS || typeof d.text !== 'string') {
      return 'Each shared document needs a name and its text.';
    }
    const notes = d.analysisNotes === undefined ? [] : d.analysisNotes;
    if (!Array.isArray(notes) || notes.length > MAX_SHARED_NOTES || !notes.every((n) => typeof n === 'string' && n.length <= MAX_SHARED_NOTE_CHARS)) {
      return `Each shared document may carry at most ${MAX_SHARED_NOTES} analysis notes.`;
    }
    const cleanNotes = (notes as string[]).map((n) => n.trim()).filter(Boolean);
    if (!d.text.trim() && !cleanNotes.length) return 'A shared document has no readable text.';
    total += d.text.length + cleanNotes.reduce((n, s) => n + s.length, 0);
    if (total > MAX_SHARED_TEXT_CHARS) return 'The shared documents are too long. Share fewer documents.';
    out.push({ name: d.name.trim(), text: d.text, analysisNotes: cleanNotes });
  }
  return out;
}

/** The owner's case with the shared documents added: their text as document passages, their saved analysis as findings. */
export function withSharedDocuments(snapshot: CaseSnapshot, documents: readonly SharedDocument[]): CaseSnapshot {
  if (!documents.length) return snapshot;
  const blocks = documents.filter((d) => d.text.trim()).map((d) => `[Document: ${d.name}]\n${d.text}`);
  const documentText = [snapshot.documentText, ...blocks].filter((t): t is string => Boolean(t && t.trim())).join('\n\n') || null;
  const notes: CaseFinding[] = documents.flatMap((d, i) => d.analysisNotes.map((note, j) => ({
    id: `shared-${i + 1}-${j + 1}`,
    summary: `Saved analysis of "${d.name}": ${note}`,
    label: 'AI_INTERPRETATION' as const,
    analysisMode: null,
    documentId: null,
    pageNumber: null,
    quote: null,
    eventDate: null,
    origin: 'analysis_item' as const,
  })));
  return { ...snapshot, documentText, analyzerFindings: [...snapshot.analyzerFindings, ...notes] };
}
