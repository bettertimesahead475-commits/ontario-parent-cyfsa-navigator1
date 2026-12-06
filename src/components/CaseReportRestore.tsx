import React, { useState } from "react";
import { apiFetch } from "../utils/api";
import { currentQueueOwner } from "../utils/caseWorkspace/durableQueue";
import { browserSyncStorage, readSelectedCaseId } from "../utils/caseWorkspace/syncClient";

/** One saved report, as returned by the owner-checked report route. Read-only. */
export interface RestoredReport {
  analysisId: string;
  mode: "basic" | "deep";
  savedAt: string | null;
  summary: string | null;
}

export interface RestoredDocument {
  documentId: string;
  filename: string;
  reports: RestoredReport[];
}

interface RestoreState {
  owner: string;
  caseId: string;
  documents: RestoredDocument[];
}

const DOCUMENT_KEY = /^doc-[0-9a-f]{8}$/;

function summaryOf(report: unknown): string | null {
  if (!report || typeof report !== "object") return null;
  const value = (report as { summary?: unknown }).summary;
  return typeof value === "string" && value.trim() ? value : null;
}

/**
 * Restores full analysis reports saved to the signed-in account's case, on a device that did not run the analysis.
 *
 * It only issues GET requests, and only after the parent asks. It never enqueues an analysis, never posts a result,
 * and never calls a credit or entitlement route. It never changes this browser's own results. The restored view is
 * kept in memory only and is shown only while the same account is signed in, so another account on a shared browser
 * never sees it.
 */
export default function CaseReportRestore() {
  const [state, setState] = useState<RestoreState | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const owner = currentQueueOwner();
  // Restored results belong to the account that loaded them. A different or signed-out account sees none.
  const visible = state && owner && state.owner === owner ? state : null;

  async function restore() {
    const current = currentQueueOwner();
    const caseId = readSelectedCaseId(browserSyncStorage);
    if (!current) { setStatus("Sign in to load reports saved to your case."); return; }
    if (!caseId) { setStatus("Choose a case first. Nothing was loaded."); return; }
    setBusy(true);
    setStatus(null);
    try {
      const listed = await apiFetch(`/api/workspace/cases/${encodeURIComponent(caseId)}/documents`);
      if (!listed.ok) { setStatus("Saved reports could not be loaded. Nothing on this device has changed."); return; }
      const body = await listed.json() as { items?: { id?: string; filename?: string; documentKey?: string | null }[] };
      const documents: RestoredDocument[] = [];
      for (const item of body.items ?? []) {
        if (!item.documentKey || !DOCUMENT_KEY.test(item.documentKey)) continue;
        const res = await apiFetch(`/api/workspace/cases/${encodeURIComponent(caseId)}/analysis-reports?documentId=${encodeURIComponent(item.documentKey)}`);
        if (!res.ok) continue;
        const saved = await res.json() as { reports?: { analysisId: string; mode: "basic" | "deep"; savedAt?: string; report?: unknown }[] };
        const reports = (saved.reports ?? []).map(r => ({ analysisId: r.analysisId, mode: r.mode, savedAt: r.savedAt ?? null, summary: summaryOf(r.report) }));
        if (reports.length) documents.push({ documentId: item.documentKey, filename: String(item.filename ?? "Document"), reports });
      }
      // Replaces any earlier restored view; the local analyzer state is never touched.
      setState({ owner: current, caseId, documents });
      setStatus(documents.length ? null : "No saved reports were found for your case.");
    } catch {
      setStatus("Saved reports could not be loaded. Nothing on this device has changed.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-label="Saved reports on your case" className="rounded-lg border border-slate-200 bg-white p-3 text-sm space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" disabled={busy} className="underline font-semibold" onClick={restore}>
          Load saved reports from your case
        </button>
        {visible && <button type="button" className="underline" onClick={() => setState(null)}>Hide saved reports</button>}
      </div>
      {status && <p role="status">{status}</p>}
      {visible && visible.documents.map(doc => (
        <div key={doc.documentId} data-testid="restored-document" className="space-y-1">
          <p className="font-semibold">{doc.filename}</p>
          <ul className="list-disc pl-5 space-y-1">
            {doc.reports.map(r => (
              <li key={r.analysisId} data-testid="restored-report">
                {r.mode === "deep" ? "Deep" : "Quick"} review{r.savedAt ? `, saved ${new Date(r.savedAt).toLocaleString()}` : ""}
                {r.summary ? <span className="block text-slate-700">{r.summary}</span> : null}
              </li>
            ))}
          </ul>
        </div>
      ))}
    </section>
  );
}
