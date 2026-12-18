import React, { Fragment, useEffect, useState, useSyncExternalStore } from "react";
import { onAuthStateChanged } from "firebase/auth";
import { auth } from "../utils/firebase";
import { listBrowserWorkspaceDocuments, LOCAL_WORKSPACE_EVENT, type LocalWorkspaceRecord } from "../utils/caseWorkspace/localWorkspace";
import { BINDER_LIMIT_CHARS, BINDER_LIMIT_FILES, BINDER_RECOVERY_HEADER } from "../../shared/browserAssessmentLimits";
import { apiFetch } from "../utils/api";
import {
  ASSESSMENT_DISCLAIMER, CASE_ASSESSMENT_LABELS, PARENT_CASE_ASSESSMENT_LABELS, REVIEW_LIST_LABELS, renderCaseAssessmentHtml, type CaseAssessmentView,
} from "../utils/caseWorkspace/assessmentExport";
import type { Citation, EntryReview, PointDifference, SourceEntry } from "../utils/caseWorkspace/caseAssessment";

const CHECK_TONE: Record<string, string> = {
  verified: "text-green-800", relocated: "text-amber-800", cited: "text-slate-700",
  partially_supported: "text-amber-800", unverified: "text-red-800",
};

/** A citation the reader can open. Older reports without a source index show the reference as plain text. */
function CitationLink({ citation, sources, onOpen }: { citation: Citation; sources?: Record<string, SourceEntry>; onOpen: (s: SourceEntry) => void }) {
  const source = sources?.[citation.id];
  if (!source) return <span>{citation.reference}</span>;
  return (
    <button type="button" className="underline text-indigo-900" onClick={() => onOpen(source)}
      aria-label={`Open source: ${citation.reference}`}>
      {citation.reference}
    </button>
  );
}

function EntryExtras({ entry, sources, onOpen }: {
  entry: { check?: { status: string; label: string; note?: string }; review?: EntryReview; difference?: PointDifference };
  sources?: Record<string, SourceEntry>;
  onOpen: (s: SourceEntry) => void;
}) {
  return <>
    {entry.difference && (
      <p className="text-sm"><strong>{entry.difference.label}:</strong> {entry.difference.explanation}</p>
    )}
    {entry.review && (
      <dl className="text-sm" aria-label="What the documents say about this claim">
        {REVIEW_LIST_LABELS.map(({ key, label }) => (
          <div key={key} className="flex flex-wrap gap-1">
            <dt className="font-semibold">{label}:</dt>
            <dd>
              {entry.review![key].length === 0 ? "none found in these documents" : entry.review![key].map((c, i) => (
                <React.Fragment key={c.id}>{i > 0 && "; "}<CitationLink citation={c} sources={sources} onOpen={onOpen} /></React.Fragment>
              ))}
            </dd>
          </div>
        ))}
      </dl>
    )}
    {entry.check && (
      <p className={`text-sm ${CHECK_TONE[entry.check.status] ?? ""}`} data-check={entry.check.status}>
        {entry.check.label}{entry.check.note ? `. ${entry.check.note}` : ""}
      </p>
    )}
  </>;
}
import { loadPdfFonts, renderCaseAssessmentPdf } from "../utils/caseWorkspace/assessmentPdf";

const getOwner = () => auth.currentUser?.uid ?? null;
const subscribe = (listener: () => void) => onAuthStateChanged(auth, listener);
const storageKey = (owner: string, matterId: string, kind: string) =>
  'CYFSA_CASE_ASSESSMENT_' + JSON.stringify([owner, matterId, kind]);

/** Changing cases or accounts remounts the panel so prior evidence is never shown under a new case. */
export default function CaseAssessmentPanel({ matterId, browserBinder = false }: { matterId: string; browserBinder?: boolean }) {
  const owner = useSyncExternalStore(subscribe, getOwner, () => null);
  return <Fragment key={JSON.stringify([owner, matterId, browserBinder])}>
    <CaseAssessment owner={owner} matterId={matterId} browserBinder={browserBinder} />
  </Fragment>;
}

function CaseAssessment({ matterId, browserBinder, owner }: { matterId: string; browserBinder: boolean; owner: string | null }) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<CaseAssessmentView | null>(null);
  const [mode, setMode] = useState<"parent" | "professional">("parent");
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [records, setRecords] = useState<LocalWorkspaceRecord[]>([]);
  const [skipped, setSkipped] = useState<string[]>([]);
  const [selection, setSelection] = useState<string[] | null>(null);
  useEffect(() => {
    if (!browserBinder || !owner || !open) return;
    let cancelled = false;
    let generation = 0;
    const read = () => {
      const attempt = ++generation;
      void listBrowserWorkspaceDocuments(owner, matterId).then(result => {
        if (cancelled || attempt !== generation || owner !== getOwner()) return;
        const filed = result.filter(record => record.caseId === matterId);
        setRecords(filed.filter(record => record.extractedText.trim()));
        setSkipped(filed.filter(record => !record.extractedText.trim()).map(record => record.filename));
      }).catch(() => {
        if (!cancelled && attempt === generation) { setRecords([]); setError("This browser could not open the Binder files."); }
      });
    };
    read();
    window.addEventListener(LOCAL_WORKSPACE_EVENT, read);
    return () => { cancelled = true; window.removeEventListener(LOCAL_WORKSPACE_EVENT, read); };
  }, [browserBinder, matterId, open, owner]);

  const selected = records.filter(record => selection === null || selection.includes(record.key));
  const overLimit = selected.length > BINDER_LIMIT_FILES ||
    selected.reduce((sum, record) => sum + record.extractedText.length, 0) > BINDER_LIMIT_CHARS;
  const noSelection = browserBinder && (!owner || !selected.length || overLimit);
  const [opened, setOpened] = useState<SourceEntry | null>(null);
  const [fileError, setFileError] = useState("");

  const base = `/api/workspace/cases/${encodeURIComponent(matterId)}/assessment`;

  async function readView(res: Response): Promise<CaseAssessmentView | null> {
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error(typeof body?.error === "string" ? body.error : "The assessment could not be loaded.");
    return body?.parent ? (body as CaseAssessmentView) : null;
  }

  async function loadSaved() {
    setBusy(true); setError(""); setNotice("");
    try {
      let secret: string | null = null;
      if (browserBinder && owner) {
        try {
          const cached = localStorage.getItem(storageKey(owner, matterId, "report"));
          if (cached) {
            const stored = JSON.parse(cached) as CaseAssessmentView;
            if (stored.parent && (!("pendingSettlement" in stored) || stored.pendingSettlement !== true)) {
              if (getOwner() === owner) setView(stored);
              return;
            }
          }
          secret = localStorage.getItem(storageKey(owner, matterId, "key"));
        } catch { /* legacy online reports can still be loaded */ }
      }
      const saved = await readView(await apiFetch(base, { method: "GET", headers: secret ? { [BINDER_RECOVERY_HEADER]: secret } : {} }));
      if (getOwner() !== owner) return;
      setView(saved);
      if (!saved) setNotice("No saved assessment for this case yet.");
      else if (browserBinder && owner && secret) saveLocal(saved, owner);
    } catch (e) {
      setError(e instanceof Error ? e.message : "The assessment could not be loaded.");
    } finally {
      setBusy(false);
    }
  }

  function saveLocal(value: CaseAssessmentView, uid: string) {
    try {
      localStorage.setItem(storageKey(uid, matterId, "report"), JSON.stringify(value));
      return true;
    } catch { return false; }
  }

  async function generate() {
    if (noSelection || getOwner() !== owner) return;
    setConfirming(false); setBusy(true); setError(""); setNotice("");
    try {
      const payload = { requestId: crypto.randomUUID() };
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (browserBinder && owner) {
        const address = storageKey(owner, matterId, "key");
        try {
          let secret = localStorage.getItem(address);
          if (!secret || !/^[a-f0-9]{64}$/.test(secret)) {
            secret = Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, "0")).join("");
            localStorage.setItem(address, secret);
          }
          headers[BINDER_RECOVERY_HEADER] = secret;
        } catch {
          throw new Error("Allow browser storage so you can reopen this assessment safely. Nothing was sent or charged.");
        }
        Object.assign(payload, {
          shareBrowserText: true,
          browserDocuments: selected.map(record => ({ name: record.filename, text: record.extractedText })),
        });
      }
      const created = await readView(await apiFetch(base, {
        method: "POST", headers, body: JSON.stringify(payload),
      }));
      if (getOwner() !== owner) return;
      setView(created);
      if (!created) return;
      const saved = !browserBinder || !owner || saveLocal(created, owner);
      setNotice(saved ? "Assessment ready. Check each point against the source it cites."
        : "Assessment ready. This browser could not save a copy. Download it now to keep it.");
    } catch (e) {
      setError(e instanceof Error ? e.message : "The assessment could not be completed. Retry safely.");
    } finally {
      setBusy(false);
    }
  }

  function saveBlob(blob: Blob, filename: string) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  /** Native PDF of the chosen view. */
  async function downloadPdf() {
    if (!view) return;
    setError("");
    try {
      const fonts = await loadPdfFonts();
      const bytes = await renderCaseAssessmentPdf(view, mode, fonts);
      saveBlob(new Blob([bytes], { type: "application/pdf" }), `case-assessment-${mode}.pdf`);
    } catch {
      setError("The PDF could not be prepared. Nothing was downloaded. Try again, or download the HTML copy, which contains the same text.");
    }
  }

  /** Opens the stored original of a cited document, through the signed-in owner's own access. */
  async function openOriginal(source: SourceEntry) {
    setFileError("");
    if (browserBinder) {
      // Binder files stay in this browser: open the copy filed under this case, never a server copy.
      const record = records.find(r => r.caseId === matterId && r.filename === source.document && r.originalContent);
      if (!record?.originalContent || owner !== getOwner()) {
        setFileError("The original file is not saved in this browser. The cited paragraph is shown above.");
        return;
      }
      try {
        const bytes = record.mimeType === "text/plain"
          ? record.originalContent
          : Uint8Array.from(atob(record.originalContent), c => c.charCodeAt(0));
        const type = record.mimeType === "text/plain" ? "text/plain;charset=utf-8" : record.mimeType || "application/octet-stream";
        const url = URL.createObjectURL(new Blob([bytes], { type }));
        window.open(url, "_blank", "noopener");
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
      } catch {
        setFileError("The original file could not be opened. The cited paragraph is shown above.");
      }
      return;
    }
    try {
      const res = await apiFetch(`/api/workspace/cases/${encodeURIComponent(matterId)}/documents/${encodeURIComponent(source.documentId)}/file`, { method: "GET" });
      if (!res.ok) throw new Error();
      const url = URL.createObjectURL(await res.blob());
      window.open(url, "_blank", "noopener");
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch {
      setFileError("The original file could not be opened. The cited paragraph is shown above.");
    }
  }

  function downloadHtml() {
    if (!view) return;
    saveBlob(new Blob([renderCaseAssessmentHtml(view, mode)], { type: "text/html;charset=utf-8" }), `case-assessment-${mode}.html`);
  }

  return (
    <section aria-label="Case assessment" className="rounded-xl border border-indigo-200 bg-white p-4 space-y-3">
      <button type="button" aria-expanded={open} className="font-bold text-indigo-900"
        onClick={() => { const next = !open; setOpen(next); if (next && !view) void loadSaved(); }}>
        Case assessment from your documents
      </button>
      {open && <>
        <p className="text-sm">
          {browserBinder ? "The assessment compares the Binder files you select for this case."
            : "The assessment reads this case’s online documents, not browser-only Binder files."}
          {" "}Each point cites the document, page and paragraph it came from.
        </p>
        {browserBinder && <>
          <fieldset className="space-y-1 text-sm" disabled={busy || confirming}>
            <legend className="font-semibold">Binder files to include</legend>
            {!records.length && <p>No readable Binder files for this case. Run text extraction in the Analyzer or move unfiled documents into this case.</p>}
            {records.map(record => <label key={record.key} className="flex gap-2">
              <input type="checkbox" checked={selected.includes(record)} onChange={event => {
                const keys = selected.map(file => file.key);
                setSelection(event.target.checked ? [...keys, record.key] : keys.filter(key => key !== record.key));
              }} />
              <span>{record.filename}</span>
            </label>)}
          </fieldset>
          {!!skipped.length && <p className="text-sm">Not included (no readable text): {skipped.join(", ")}.</p>}
          {overLimit && <p className="text-sm">Select fewer files. One assessment can use up to {BINDER_LIMIT_FILES} files and {BINDER_LIMIT_CHARS.toLocaleString()} characters.</p>}
        </>}
        <p className="text-sm">{ASSESSMENT_DISCLAIMER}</p>
        {!confirming ? (
          <button type="button" disabled={busy || noSelection} onClick={() => setConfirming(true)}
            className="rounded bg-indigo-900 px-4 py-2 text-white disabled:opacity-50">
            Generate assessment
          </button>
        ) : (
          <div className="space-y-2 rounded border p-3">
            <p className="text-sm">
              This uses one assessment credit from your Pro allowance. Reopening a saved assessment and retrying a failed one add no charge.
            </p>
            {browserBinder && <p className="text-sm">
              Confirming sends the names and extracted text of the {selected.length} selected files for AI processing.
              The original files are not sent to the AI provider. Navigator can recover an encrypted copy for 24 hours, then schedules it for deletion,
              and saves your copy in this browser. The AI provider’s own retention rules may differ.
            </p>}
            <div className="flex gap-2">
              <button type="button" disabled={busy || noSelection} onClick={() => void generate()} className="rounded bg-indigo-900 px-4 py-2 text-white">
                Confirm and use one credit
              </button>
              <button type="button" onClick={() => setConfirming(false)} className="border rounded px-4 py-2">Cancel</button>
            </div>
          </div>
        )}
        {busy && <p role="status">Working…</p>}
        {notice && <p role="status">{notice}</p>}
        {error && <p role="alert">{error}</p>}
        {view && <div className="space-y-4">
          <p className="text-sm">Sources reviewed: {view.sourceCount}.</p>
          {view.documentsWithoutText.length > 0 && <p className="text-sm">Not included (no readable text): {view.documentsWithoutText.join(", ")}.</p>}
          {view.unpaginated.length > 0 && <p className="text-sm">Page numbers unavailable for: {view.unpaginated.join(", ")}. Shown as page 1.</p>}
          {view.firewall && (
            <p className="text-sm" data-testid="firewall-summary">
              Citation check: {view.firewall.verified} quotation{view.firewall.verified === 1 ? "" : "s"} matched word for word
              {view.firewall.relocated ? `, ${view.firewall.relocated} moved to the paragraph that holds them` : ""}
              {view.firewall.partlySupported ? `, ${view.firewall.partlySupported} partly supported` : ""}
              {view.firewall.unverified ? `, ${view.firewall.unverified} held back because the words could not be found` : ""}.
            </p>
          )}
          <div className="flex flex-wrap gap-2" role="group" aria-label="View">
            <button type="button" aria-pressed={mode === "parent"} onClick={() => setMode("parent")} className="border rounded px-3 py-2">Parent view</button>
            <button type="button" aria-pressed={mode === "professional"} onClick={() => setMode("professional")} className="border rounded px-3 py-2">Professional brief</button>
            <button type="button" onClick={() => void downloadPdf()} className="rounded bg-indigo-900 px-3 py-2 text-white">
              Download PDF ({mode === "parent" ? "parent view" : "professional brief"})
            </button>
            <button type="button" onClick={downloadHtml} className="border rounded px-3 py-2">
              Download HTML copy
            </button>
          </div>
          {mode === "parent" ? view.parent.sections.map(section => (
            <section key={section.category}>
              <h3 className="font-bold">{PARENT_CASE_ASSESSMENT_LABELS[section.category]}</h3>
              <ul className="list-disc pl-5">
                {section.entries.map((e, i) => (
                  <li key={i}>
                    {e.text} <em className="text-sm">{e.basis}</em>{" "}
                    <span className="text-sm">
                      {e.citations?.length
                        ? e.citations.map((c, j) => <React.Fragment key={c.id}>{j > 0 && "; "}<CitationLink citation={c} sources={view.sources} onOpen={setOpened} /></React.Fragment>)
                        : e.references.join("; ")}
                    </span>
                    <EntryExtras entry={e} sources={view.sources} onOpen={setOpened} />
                  </li>
                ))}
              </ul>
            </section>
          )) : view.professional.map(section => (
            <section key={section.category}>
              <h3 className="font-bold">{CASE_ASSESSMENT_LABELS[section.category]}</h3>
              {section.entries.map((e, i) => (
                <div key={i} className="mb-3">
                  <p>{e.text} <em className="text-sm">{e.basis}</em></p>
                  {e.quote && <blockquote className="border-l-4 pl-3 text-sm">{e.quote}</blockquote>}
                  <ul className="list-disc pl-5 text-sm">
                    {e.sources.map(s => (
                      <li key={s.id}>
                        <strong><CitationLink citation={{ id: s.id, reference: s.reference }} sources={view.sources} onOpen={setOpened} /></strong>
                        <pre className="whitespace-pre-wrap">{s.text}</pre>
                      </li>
                    ))}
                  </ul>
                  <EntryExtras entry={e} sources={view.sources} onOpen={setOpened} />
                </div>
              ))}
            </section>
          ))}
        </div>}
        {opened && (
          <div role="dialog" aria-modal="true" aria-label="Cited source" className="rounded border-2 border-indigo-900 bg-indigo-50 p-3 space-y-2">
            <p className="font-bold">{opened.reference}</p>
            <blockquote className="border-l-4 pl-3 whitespace-pre-wrap" data-testid="cited-paragraph">{opened.text}</blockquote>
            <div className="flex gap-2">
              <button type="button" className="border rounded px-3 py-2" onClick={() => void openOriginal(opened)}>Open original file</button>
              <button type="button" className="border rounded px-3 py-2" onClick={() => { setOpened(null); setFileError(""); }}>Close</button>
            </div>
            {fileError && <p role="alert">{fileError}</p>}
          </div>
        )}
      </>}
    </section>
  );
}
