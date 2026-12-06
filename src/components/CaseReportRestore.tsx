import React, { useEffect, useRef, useState } from "react";
import { apiFetch } from "../utils/api";
import { currentQueueOwner } from "../utils/caseWorkspace/durableQueue";
import { browserSyncStorage, readSelectedCaseId } from "../utils/caseWorkspace/syncClient";
import { normalizeAnalysisReport } from "../utils/analysisReport";
import { ReportSections } from "./ReportSections";

/** One saved report, as returned by the owner-checked report route. The full report is kept for rendering. */
export interface RestoredReport {
  analysisId: string;
  mode: "basic" | "deep";
  savedAt: string | null;
  report: Record<string, unknown>;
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
  /** Documents whose reports could not be fully loaded. Other documents are still shown. */
  partialDocuments: number;
}

const DOCUMENT_KEY = /^doc-[0-9a-f]{8}$/;
const MODE_LABEL = { basic: "Quick review", deep: "Forensic Deep Scan" } as const;

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Returns a renderable report, or null when the saved record is not a complete, recognised report. */
function toRestored(raw: unknown): RestoredReport | null {
  if (!isObject(raw) || typeof raw.analysisId !== "string" || !isObject(raw.report)) return null;
  const mode = raw.mode === "deep" ? "deep" : raw.mode === "basic" ? "basic" : null;
  if (!mode) return null;
  const report = normalizeAnalysisReport(raw.report as never) as Record<string, unknown>;
  return { analysisId: raw.analysisId, mode, savedAt: typeof raw.savedAt === "string" ? raw.savedAt : null, report };
}

/**
 * Restores full analysis reports saved to the signed-in account's case, on a device that did not run the analysis.
 *
 * It only issues GET requests, and only after the parent asks. It never enqueues an analysis, never posts a result,
 * and never calls a credit or entitlement route. It never changes this browser's own results. The restored view is
 * kept in memory only. It is shown only while the same account and the same selected case are current, and any change
 * to either ends the view and discards responses still in flight.
 */
export default function CaseReportRestore() {
  const [state, setState] = useState<RestoreState | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);

  const owner = currentQueueOwner();
  const caseId = readSelectedCaseId(browserSyncStorage);
  const visible = state && owner && caseId && state.owner === owner && state.caseId === caseId ? state : null;

  // Any change of account or case ends the view and invalidates requests still in flight.
  useEffect(() => {
    generation.current += 1;
    setState(null);
    setStatus(null);
    setBusy(false);
  }, [owner, caseId]);

  async function restore() {
    const current = currentQueueOwner();
    const selected = readSelectedCaseId(browserSyncStorage);
    if (!current) { setStatus("Sign in to load reports saved to your case."); return; }
    if (!selected) { setStatus("Choose a case first. Nothing was loaded."); return; }
    const token = ++generation.current;
    // Checked after every await: a response may apply only if it is still the latest request for this account and case.
    const still = () => token === generation.current && currentQueueOwner() === current && readSelectedCaseId(browserSyncStorage) === selected;
    setBusy(true);
    setStatus(null);
    try {
      const listed = await apiFetch(`/api/workspace/cases/${encodeURIComponent(selected)}/documents`);
      if (!still()) return;
      if (!listed.ok) { setStatus("Saved reports could not be loaded. Nothing on this device has changed."); return; }
      const body = await listed.json() as { items?: { id?: string; filename?: string; documentKey?: string | null }[] };
      if (!still()) return;
      const documents: RestoredDocument[] = [];
      let partialDocuments = 0;
      for (const item of body.items ?? []) {
        if (!item.documentKey || !DOCUMENT_KEY.test(item.documentKey)) continue;
        try {
          const res = await apiFetch(`/api/workspace/cases/${encodeURIComponent(selected)}/analysis-reports?documentId=${encodeURIComponent(item.documentKey)}`);
          if (!still()) return;
          if (!res.ok) { partialDocuments += 1; continue; }
          const saved = await res.json() as { reports?: unknown[] };
          if (!still()) return;
          const listedReports = Array.isArray(saved.reports) ? saved.reports : [];
          const reports = listedReports.map(toRestored).filter((r): r is RestoredReport => r !== null);
          if (reports.length < listedReports.length) partialDocuments += 1;
          if (reports.length) documents.push({ documentId: item.documentKey, filename: String(item.filename ?? "Document"), reports });
        } catch {
          if (!still()) return;
          partialDocuments += 1;
        }
      }
      if (!still()) return;
      // Replaces any earlier restored view; this browser's own analyzer state is never touched.
      setState({ owner: current, caseId: selected, documents, partialDocuments });
      if (partialDocuments) {
        setStatus(`${partialDocuments} saved ${partialDocuments === 1 ? "document" : "documents"} could not be fully loaded. Load again to retry.`);
      } else if (!documents.length) {
        setStatus("No saved reports were found for your case.");
      }
    } catch {
      if (still()) setStatus("Saved reports could not be loaded. Nothing on this device has changed.");
    } finally {
      if (token === generation.current) setBusy(false);
    }
  }

  return (
    <section aria-label="Saved reports on your case" className="rounded-lg border border-slate-200 bg-white p-3 text-sm space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" disabled={busy} className="underline font-semibold" onClick={restore}>
          Load saved reports from your case
        </button>
        {visible && (
          <button type="button" className="underline" onClick={() => { setState(null); setStatus(null); }}>Hide saved reports</button>
        )}
      </div>
      {status && <p role="status">{status}</p>}
      {visible && visible.documents.map(doc => (
        <div key={doc.documentId} data-testid="restored-document" className="space-y-2">
          <p className="font-semibold">{doc.filename}</p>
          {doc.reports.map(r => (
            <details key={r.analysisId} data-testid="restored-report" className="rounded-lg border border-slate-200 bg-white p-3">
              <summary className="cursor-pointer font-semibold">
                {MODE_LABEL[r.mode]}{r.savedAt ? `, saved ${new Date(r.savedAt).toLocaleString()}` : ""}
              </summary>
              <div className="mt-3">
                <ReportSections report={r.report as never} audience="parent" />
              </div>
            </details>
          ))}
        </div>
      ))}
    </section>
  );
}
