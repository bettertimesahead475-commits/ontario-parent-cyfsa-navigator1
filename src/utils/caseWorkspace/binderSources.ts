import { saveBrowserWorkspaceDocument, type LocalWorkspaceRecord } from './localWorkspace';
import { BINDER_LIMIT_CHARS } from '../../../shared/browserAssessmentLimits';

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

/** UTF-8, or UTF-16 with a byte-order mark (Windows "Unicode" text). Anything else is refused rather than guessed. */
async function readText(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
  let text: string;
  try { text = new TextDecoder(encoding, { fatal: true }).decode(bytes); } catch { text = '\u0000'; }
  if (text.includes('\u0000')) throw new Error(`${file.name} is not plain text that can be read. Save it as a UTF-8 text file (.txt) and attach it again. Nothing was sent or charged.`);
  return text;
}

/**
 * Adds the readable text of a file to a Binder record that has none, in this browser only. The record keeps its saved
 * analyses and original; nothing is uploaded, analysed or charged.
 */
export async function attachBinderText(record: LocalWorkspaceRecord, file: File): Promise<void> {
  const textual = /^text\/(plain|markdown)$/.test(file.type) || /\.(txt|md)$/i.test(file.name);
  if (!textual) throw new Error(`Attach a text copy (.txt) of ${record.filename}. Nothing was sent or charged.`);
  const text = (await readText(file)).replace(/\r\n?/g, '\n');
  if (!text.trim()) throw new Error(`${file.name} has no readable text. Nothing was sent or charged.`);
  if (text.length > BINDER_LIMIT_CHARS) throw new Error(`${file.name} is longer than a Final Report can read (${BINDER_LIMIT_CHARS.toLocaleString('en-CA')} characters). Attach a shorter text copy. Nothing was sent or charged.`);
  await saveBrowserWorkspaceDocument({ owner: record.owner, caseId: record.caseId }, record.documentId, undefined, text);
}
