/**
 * Case Workspace documents the parent can share with Navigator.
 *
 * The live Workspace keeps each document's extracted text and its saved Analyzer report in this browser. Sharing sends
 * that text and a few notes from the saved report with the message; the document is not analyzed again, so no analysis
 * credit is used. Only the signed-in owner's documents for the chosen case are offered.
 */
import type { AnalysisReport } from "../../types";
import { listBrowserWorkspaceDocuments } from "../../utils/caseWorkspace/localWorkspace";
import { looksLikeRawFile } from "../../utils/caseWorkspace/syncClient";

/** Kept in step with shared/navigator-ai/shared-documents.ts. */
export const SHARE_LIMITS = { documents: 6, totalChars: 90_000, notes: 12, noteChars: 600, nameChars: 240 } as const;

export interface ShareableDocument {
  readonly key: string;
  readonly name: string;
  readonly text: string;
  readonly analysisNotes: string[];
  readonly hasReport: boolean;
  readonly size: number;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** A few plain notes from a saved report: its summary, hearing date, and flagged passages with their evidence type. */
export function reportNotes(report: AnalysisReport | undefined): string[] {
  if (!report) return [];
  const notes: string[] = [];
  if (report.fileSummary?.trim()) notes.push(`Summary: ${report.fileSummary.trim()}`);
  if (report.metadata?.hearingDate?.trim()) notes.push(`Hearing date shown in the document: ${report.metadata.hearingDate.trim()}`);
  for (const f of report.redFlags ?? []) {
    const phrase = f.phraseDetected?.trim();
    if (!phrase) continue;
    const kind = f.evidenceClassification ? ` [${String(f.evidenceClassification).replace(/_/g, " ").toLowerCase()}]` : "";
    const located = f.quoteVerified === false ? " (quote not found in the document)" : "";
    notes.push(`${f.category || "Flagged passage"}${kind}: "${phrase}"${located}`);
  }
  return [...new Set(notes.map((n) => clip(n, SHARE_LIMITS.noteChars)))].slice(0, SHARE_LIMITS.notes);
}

export async function listShareableDocuments(owner: string | null, caseId: string): Promise<ShareableDocument[]> {
  if (!owner || !caseId) return [];
  const rows = await listBrowserWorkspaceDocuments(owner, caseId).catch(() => []);
  return rows.filter((row) => row.owner === owner && row.caseId === caseId).flatMap((row) => {
    const raw = row.extractedText?.trim() ?? "";
    const text = raw && !looksLikeRawFile(raw) ? raw : "";
    const report = row.reports?.deep || row.reports?.basic;
    const analysisNotes = reportNotes(report);
    if (!text && !analysisNotes.length) return [];
    const size = text.length + analysisNotes.reduce((n, s) => n + s.length, 0);
    return [{ key: row.key, name: clip(row.filename || "Document", SHARE_LIMITS.nameChars), text, analysisNotes, hasReport: Boolean(report), size }];
  });
}
