import React, { Fragment, useEffect, useState, useSyncExternalStore } from "react";
import { onAuthStateChanged } from "firebase/auth";
import { auth } from "../utils/firebase";
import { listBrowserWorkspaceDocuments, LOCAL_WORKSPACE_EVENT, type LocalWorkspaceRecord } from "../utils/caseWorkspace/localWorkspace";
import { ATTACHABLE_TEXT, attachBinderText, missingSources, uniqueBinderSources, type MissingSource } from "../utils/caseWorkspace/binderSources";
import { BINDER_LIMIT_CHARS, BINDER_LIMIT_FILES, BINDER_RECOVERY_HEADER } from "../../shared/browserAssessmentLimits";
import { apiFetch } from "../utils/api";
import {
  ASSESSMENT_DISCLAIMER, CASE_ASSESSMENT_LABELS, PARENT_CASE_ASSESSMENT_LABELS, renderCaseAssessmentHtml, type CaseAssessmentView,
} from "../utils/caseWorkspace/assessmentExport";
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
  const [missing, setMissing] = useState<MissingSource[]>([]);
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
        setMissing(missingSources(filed));
      }).catch(() => {
        if (!cancelled && attempt === generation) { setRecords([]); setError("This browser could not open the Binder files."); }
      });
    };
    read();
    window.addEventListener(LOCAL_WORKSPACE_EVENT, read);
    return () => { cancelled = true; window.removeEventListener(LOCAL_WORKSPACE_EVENT, read); };
  }, [browserBinder, matterId, open, owner]);

  const chosen = records.filter(record => selection === null || selection.includes(record.key));
  const { include: selected, duplicates } = uniqueBinderSources(chosen);
  const overLimit = selected.length > BINDER_LIMIT_FILES ||
    selected.reduce((sum, record) => sum + record.extractedText.length, 0) > BINDER_LIMIT_CHARS;
  const noSelection = browserBinder && (!owner || !selected.length || overLimit);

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
              <input type="checkbox" checked={chosen.includes(record)} onChange={event => {
                const keys = chosen.map(file => file.key);
                setSelection(event.target.checked ? [...keys, record.key] : keys.filter(key => key !== record.key));
              }} />
              <span>{record.filename}</span>
            </label>)}
          </fieldset>
          {missing.map(({ record, analysed }) => <div key={record.key} className="text-sm space-y-1" data-testid="missing-source">
            <p>
              {analysed
                ? <>“{record.filename}” has a saved analysis, but the report also needs its text, which this browser doesn’t have.</>
                : <>“{record.filename}” has no readable text in this browser.</>}
              {" "}Attach a text copy of {record.filename} to include it. {analysed ? "Its saved analysis is kept and isn’t run again. " : ""}Nothing is sent or charged until you confirm a report.
            </p>
            <label className="block">
              <span className="font-semibold">Attach text for {record.filename}</span>{" "}
              <input type="file" accept={ATTACHABLE_TEXT} disabled={busy || confirming} onChange={event => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (!file) return;
                setError("");
                void attachBinderText(record, file).then(() => setNotice(`Text attached to ${record.filename}. It stays in this browser.`),
                  e => setError(e instanceof Error ? e.message : "The text could not be attached. Nothing was sent or charged."));
              }} />
            </label>
          </div>)}
          {!!duplicates.length && <p className="text-sm">Included once (same text): {duplicates.map(d => `${d.filename} matches ${d.sameAs}`).join("; ")}.</p>}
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
              This uses one assessment credit from your Pro allowance. Without a plan, it uses your free Final Report, which covers your one demonstration document only. Reopening a saved assessment and retrying a failed one add no charge.
            </p>
            {browserBinder && <p className="text-sm">
              Confirming sends the names and extracted text of the {selected.length} selected files for AI processing.
              The original files stay in this browser. Navigator can recover an encrypted copy for 24 hours, then schedules it for deletion,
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
                  <li key={i}>{e.text} <em className="text-sm">{e.basis}</em> <span className="text-sm">{e.references.join("; ")}</span></li>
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
                    {e.sources.map(s => <li key={s.id}><strong>{s.reference}</strong><pre className="whitespace-pre-wrap">{s.text}</pre></li>)}
                  </ul>
                </div>
              ))}
            </section>
          ))}
        </div>}
      </>}
    </section>
  );
}
