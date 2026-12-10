import { saveBrowserWorkspaceDocument, type LocalWorkspaceRecord } from './localWorkspace';

/** Same identity as the server's canonicalDocumentId: page markers, case, spacing and punctuation do not matter. */
const letters = (text: string) => text.replace(/\[Page \d+\]/gi, ' ').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/** The Binder files to send: a second copy of the same text (saved twice, or under another name) is sent once. */
export function uniqueBinderSources(records: readonly LocalWorkspaceRecord[]): {
  include: LocalWorkspaceRecord[]; duplicates: Array<{ filename: string; sameAs: string }>;
} {
  const seen = new Map<string, LocalWorkspaceRecord>();
  const include: LocalWorkspaceRecord[] = [];
  const duplicates: Array<{ filename: string; sameAs: string }> = [];
  for (const record of records) {
    const id = letters(record.extractedText) || record.extractedText.trim();
    const first = seen.get(id);
    if (first) { duplicates.push({ filename: record.filename, sameAs: first.filename }); continue; }
    seen.set(id, record);
    include.push(record);
  }
  return { include, duplicates };
}

/** A case file the report cannot read yet, and whether it already has a saved analysis. */
export interface MissingSource { record: LocalWorkspaceRecord; analysed: boolean }
export function missingSources(records: readonly LocalWorkspaceRecord[]): MissingSource[] {
  return records.filter(r => !r.extractedText.trim()).map(record => ({ record, analysed: Boolean(record.reports.basic || record.reports.deep) }));
}

export const ATTACHABLE_TEXT = '.txt,.md,text/plain,text/markdown';
const MAX_ATTACHED_CHARS = 400_000;

/**
 * Adds the readable text of a file to a Binder record that has none, in this browser only. The record keeps its saved
 * analyses and original; nothing is uploaded, analysed or charged.
 */
export async function attachBinderText(record: LocalWorkspaceRecord, file: File): Promise<void> {
  const textual = /^text\/(plain|markdown)$/.test(file.type) || /\.(txt|md)$/i.test(file.name);
  if (!textual) throw new Error(`Attach a text copy (.txt) of ${record.filename}. Nothing was sent or charged.`);
  const text = (await file.text()).replace(/\r\n?/g, '\n');
  if (!text.trim()) throw new Error(`${file.name} has no readable text. Nothing was sent or charged.`);
  if (text.length > MAX_ATTACHED_CHARS) throw new Error(`${file.name} is too long to attach here. Nothing was sent or charged.`);
  await saveBrowserWorkspaceDocument({ owner: record.owner, caseId: record.caseId }, record.documentId, undefined, text);
}
