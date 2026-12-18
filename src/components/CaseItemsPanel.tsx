import React, { useCallback, useEffect, useState } from "react";
import { apiFetch, safeReadJson } from "../utils/api";
import CaseReviewSections from "./CaseReviewSections";

/** Plain-English headings, in the order a parent should read them. */
export const ITEM_SECTIONS: { kind: string; heading: string }[] = [
  { kind: "RIGHTS_CONCERN", heading: "Possible rights concerns" },
  { kind: "PROCEDURAL_CONCERN", heading: "Possible procedural problems" },
  { kind: "ALLEGATION", heading: "Allegations that may not be supported" },
  { kind: "DISPUTED_STATEMENT", heading: "Second-hand or disputed statements" },
  { kind: "LEGAL_CHECK", heading: "Legal checks" },
  { kind: "EVENT", heading: "Key dates and events" },
  { kind: "PARTY", heading: "People named in the document" },
  { kind: "COURT_FILE_NUMBER", heading: "Court file number" },
  { kind: "EVIDENCE_GAP", heading: "Records that appear to be missing" },
  { kind: "EVIDENCE_TO_GATHER", heading: "Records to gather" },
  { kind: "QUESTION_FOR_LAWYER", heading: "Questions for your lawyer" },
  { kind: "SUGGESTED_ACTION", heading: "Things to check" },
];

export interface CaseDocument {
  id: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: string;
}

export interface CaseItem {
  id: string;
  kind: string;
  title: string;
  description: string;
  quote: string | null;
  verification: "VERBATIM_IN_DOCUMENT" | "ANALYZER_ASSERTION";
  date: string | null;
  location: { page: number | null; paragraph: number | null };
  suggestedAction: string | null;
  analysisMode: "basic" | "deep";
  /** "assistant-chat" for entries the parent saved from the Case Assistant. */
  analysisId?: string;
  conflictOf: string | null;
  parentNote: string | null;
  documentId?: string | null;
  parentStatus?: "completed" | "disputed" | "outstanding" | "not_applicable" | null;
}

function placeOf(item: CaseItem): string {
  const parts: string[] = [];
  if (item.location.page) parts.push(`page ${item.location.page}`);
  if (item.location.paragraph) parts.push(`paragraph ${item.location.paragraph}`);
  return parts.join(", ");
}

/** Shows the points the analyses placed in this case. Parents can add their own note; analysis text is never edited here. */
export default function CaseItemsPanel({ matterId }: { matterId: string }) {
  const [items, setItems] = useState<CaseItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [documentNames, setDocumentNames] = useState<Map<string, string>>(new Map());
  const [documents, setDocuments] = useState<CaseDocument[]>([]);
  const [docNotice, setDocNotice] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiFetch(`/api/workspace/cases/${encodeURIComponent(matterId)}/items`);
      const body = await safeReadJson(res);
      if (!res.ok) throw new Error("load");
      setItems(Array.isArray(body?.items) ? body.items : []);
      // Document names only label the review sections; if they fail, the points still show.
      try {
        const docRes = await apiFetch(`/api/workspace/cases/${encodeURIComponent(matterId)}/documents`);
        const docBody = await safeReadJson(docRes);
        if (docRes.ok && Array.isArray(docBody?.items)) {
          setDocuments(docBody.items);
          setDocumentNames(new Map(docBody.items.map((d: { id: string; filename: string }) => [d.id, d.filename])));
        }
      } catch { /* keep the default labels */ }
    } catch {
      setError("Your case points could not be loaded. Please try again.");
    } finally {
      setLoading(false);
    }
  }, [matterId]);

  useEffect(() => { void load(); }, [load]);

  const saveNote = async (itemId: string) => {
    const note = draft.trim() || null;
    try {
      const res = await apiFetch(`/api/workspace/cases/${encodeURIComponent(matterId)}/items/${encodeURIComponent(itemId)}`, {
        method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ parentNote: note }),
      });
      if (!res.ok) throw new Error("save");
      setItems(prev => prev.map(i => (i.id === itemId ? { ...i, parentNote: note } : i)));
      setEditing(null);
    } catch {
      setError("Your note could not be saved. Please try again.");
    }
  };

  const downloadDocument = async (doc: CaseDocument) => {
    setDocNotice(null);
    try {
      const res = await apiFetch(`/api/workspace/cases/${encodeURIComponent(matterId)}/documents/${encodeURIComponent(doc.id)}/file`);
      if (!res.ok) throw new Error("download");
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = doc.filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      setDocNotice("The original could not be opened. Please try again.");
    }
  };

  const deleteDocument = async (doc: CaseDocument) => {
    setDocNotice(null);
    try {
      const res = await apiFetch(`/api/workspace/cases/${encodeURIComponent(matterId)}/documents/${encodeURIComponent(doc.id)}`, { method: "DELETE" });
      if (!res.ok) throw new Error("delete");
      setConfirmDelete(null);
      setDocuments(prev => prev.filter(d => d.id !== doc.id));
      setDocumentNames(prev => { const next = new Map(prev); next.delete(doc.id); return next; });
      // Points derived from this document are removed on the server, so reload what the case shows.
      void load();
      setDocNotice(`${doc.filename} and its points were removed from this case.`);
    } catch {
      setDocNotice("The document could not be removed. Nothing was deleted. Please try again.");
    }
  };

  const documentSection = (documents.length > 0 || docNotice) && (
    <section aria-labelledby="case-documents-heading" className="space-y-2">
      <h2 id="case-documents-heading" className="text-base font-bold text-slate-900">Saved documents</h2>
      <p className="text-xs text-slate-600">These are saved to your account and open on any device you sign in from. Deleting one removes its original, its saved reports and the points taken from it from your account. This cannot be undone. A copy already in this browser's binder stays until you clear this browser's data.</p>
      {docNotice && <p role="status" className="text-xs text-slate-700">{docNotice}</p>}
      {documents.length > 0 && <ul className="space-y-2">
        {documents.map(doc => (
          <li key={doc.id} className="flex flex-wrap items-center justify-start gap-2 rounded-xl border border-slate-200 bg-white p-3 sm:justify-between">
            <span className="min-w-0 break-words text-sm text-slate-900">{doc.filename}</span>
            {confirmDelete === doc.id ? (
              <span className="flex w-full gap-2 sm:w-auto">
                <button type="button" onClick={() => void deleteDocument(doc)} className="rounded-lg bg-red-700 px-3 py-1.5 text-xs font-semibold text-white">Yes, delete</button>
                <button type="button" onClick={() => setConfirmDelete(null)} className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs">Keep it</button>
              </span>
            ) : (
              <span className="flex w-full gap-2 sm:w-auto">
                <button type="button" onClick={() => void downloadDocument(doc)} className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-semibold">Download original</button>
                <button type="button" onClick={() => setConfirmDelete(doc.id)} className="rounded-lg border border-red-300 px-3 py-1.5 text-xs font-semibold text-red-700">Delete</button>
              </span>
            )}
          </li>
        ))}
      </ul>}
    </section>
  );

  if (loading) return <p className="text-xs text-slate-600" aria-busy="true">Loading the points from your analyses...</p>;
  if (error) return <p role="alert" className="text-xs text-red-700">{error}</p>;
  if (items.length === 0) {
    return (
      <div className="space-y-4">
        {documentSection}
        <p className="text-xs text-slate-600">
          Points from your document reviews will appear here after you run a Basic Review or Deep Scan with this case selected.
        </p>
      </div>
    );
  }

  return (
    <section aria-labelledby="case-items-heading" className="space-y-5">
      {documentSection}
      <h2 id="case-items-heading" className="text-base font-bold text-slate-900">Points from your documents</h2>
      <CaseReviewSections matterId={matterId} items={items} documentNames={documentNames} today={new Date().toISOString().slice(0, 10)} />
      {ITEM_SECTIONS.map(section => {
        const group = items.filter(i => i.kind === section.kind);
        if (group.length === 0) return null;
        return (
          <div key={section.kind}>
            <h3 className="text-sm font-semibold text-slate-800">{section.heading}</h3>
            <ul className="mt-2 space-y-3">
              {group.map(item => (
                <li key={item.id} className="rounded-xl border border-slate-200 bg-white p-3">
                  <p className="text-sm font-medium text-slate-900">{item.title}</p>
                  {item.date && <p className="text-xs text-slate-600">Date in the document: {item.date}</p>}
                  <p className="mt-1 text-xs text-slate-700">{item.description}</p>
                  {item.quote && (
                    <blockquote className="mt-2 border-l-2 border-slate-300 pl-2 text-xs text-slate-700">
                      “{item.quote}”
                      {placeOf(item) && <footer className="mt-1 text-[11px] text-slate-500">From {placeOf(item)}</footer>}
                    </blockquote>
                  )}
                  <p className="mt-2 text-[11px] text-slate-500">
                    {item.verification === "VERBATIM_IN_DOCUMENT"
                      ? "The exact words appear in the document."
                      : item.analysisId === "assistant-chat"
                        ? "You saved this from the Case Assistant. Check it against the document."
                        : "This is the analyzer's summary. Check it against the document."}
                    {item.conflictOf && " A later review worded this point differently. Both versions are kept."}
                  </p>
                  {item.suggestedAction && <p className="mt-1 text-xs text-slate-700">Next step: {item.suggestedAction}</p>}
                  {editing === item.id ? (
                    <div className="mt-2 space-y-2">
                      <label htmlFor={`note-${item.id}`} className="block text-xs font-semibold text-slate-700">Your note</label>
                      <textarea id={`note-${item.id}`} maxLength={1000} value={draft} onChange={e => setDraft(e.target.value)}
                        className="w-full rounded-lg border border-slate-300 p-2 text-xs" rows={3} />
                      <div className="flex gap-2">
                        <button type="button" onClick={() => void saveNote(item.id)} className="rounded-lg bg-slate-800 px-3 py-1.5 text-xs font-semibold text-white">Save note</button>
                        <button type="button" onClick={() => setEditing(null)} className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs">Cancel</button>
                      </div>
                    </div>
                  ) : (
                    <div className="mt-2">
                      {item.parentNote && <p className="text-xs text-slate-700"><span className="font-semibold">Your note:</span> {item.parentNote}</p>}
                      <button type="button" onClick={() => { setEditing(item.id); setDraft(item.parentNote ?? ""); }}
                        className="mt-1 text-xs font-semibold text-brand-700 underline">{item.parentNote ? "Edit your note" : "Add a note"}</button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          </div>
        );
      })}
    </section>
  );
}
