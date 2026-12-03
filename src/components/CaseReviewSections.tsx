import React, { useMemo, useState } from "react";
import { apiFetch, safeReadJson } from "../utils/api";
import { deriveOpenItems, detectPossibleInconsistencies, PARENT_STATUSES, type ParentStatus, type ReviewItem } from "../utils/caseWorkspace/caseReview";

const STATUS_LABEL: Record<ParentStatus, string> = {
  completed: "Completed",
  disputed: "Disputed by me",
  outstanding: "Still outstanding",
  not_applicable: "No longer applies",
};

const SOURCE_NOTE: Record<string, string> = {
  court_order: "Court-ordered requirement",
  society_request: "Society request (not a court order)",
  document_statement: "Stated in a document",
  analyzer_gap: "Analyzer: appears to be missing",
  analyzer_question: "Question for your lawyer",
  suggested_action: "Suggested action (not a court requirement)",
};

function placeText(page: number | null, paragraph: number | null): string {
  const parts: string[] = [];
  if (page) parts.push(`page ${page}`);
  if (paragraph) parts.push(`paragraph ${paragraph}`);
  return parts.join(", ");
}

/**
 * Cross-document review of the case's saved points: possible inconsistencies (for checking, never
 * proven contradictions) and open items. Nothing here calls a model.
 */
export default function CaseReviewSections({
  matterId, items, documentNames, today,
}: {
  matterId: string;
  items: ReviewItem[];
  documentNames: Map<string, string>;
  today: string;
}) {
  const [statusById, setStatusById] = useState<Record<string, ParentStatus | null>>({});
  const [error, setError] = useState<string | null>(null);

  const conflicts = useMemo(() => detectPossibleInconsistencies(items, documentNames), [items, documentNames]);
  const open = useMemo(
    () => deriveOpenItems(items.map(i => ({ ...i, parentStatus: i.id in statusById ? statusById[i.id] : i.parentStatus })), documentNames, today),
    [items, documentNames, today, statusById],
  );

  const setStatus = async (itemId: string, status: ParentStatus | null) => {
    setError(null);
    try {
      const res = await apiFetch(`/api/workspace/cases/${encodeURIComponent(matterId)}/items/${encodeURIComponent(itemId)}`, {
        method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ parentStatus: status }),
      });
      await safeReadJson(res);
      if (!res.ok) throw new Error("save");
      setStatusById(prev => ({ ...prev, [itemId]: status }));
    } catch {
      setError("Your status could not be saved. Please try again.");
    }
  };

  if (conflicts.length === 0 && open.length === 0) return null;

  return (
    <div className="space-y-6">
      {error && <p role="alert" className="text-xs text-red-700">{error}</p>}

      {conflicts.length > 0 && (
        <section aria-labelledby="possible-inconsistencies-heading" className="space-y-3">
          <h3 id="possible-inconsistencies-heading" className="text-sm font-semibold text-slate-800">Possible inconsistencies to check</h3>
          <p className="text-xs text-slate-600">
            These are places where two documents describe the same matter differently. They are not proven contradictions. Check each one against the documents.
          </p>
          <ul className="space-y-3">
            {conflicts.map(c => (
              <li key={c.key} className="rounded-xl border border-amber-200 bg-amber-50 p-3">
                <p className="text-xs font-semibold text-amber-900">{c.label}</p>
                <div className="mt-2 grid gap-2 sm:grid-cols-2">
                  {c.sides.map((s, i) => (
                    <div key={i} className="text-xs text-slate-700">
                      <p className="font-medium">{s.documentName}{placeText(s.page, s.paragraph) && `, ${placeText(s.page, s.paragraph)}`}</p>
                      {s.quote ? <blockquote className="mt-1 border-l-2 border-amber-300 pl-2">“{s.quote}”</blockquote> : <p className="mt-1">{s.text}</p>}
                    </div>
                  ))}
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      {open.length > 0 && (
        <section aria-labelledby="open-items-heading" className="space-y-3">
          <h3 id="open-items-heading" className="text-sm font-semibold text-slate-800">Open items</h3>
          <p className="text-xs text-slate-600">
            Matters the documents say are still to be done. An item stays here until you mark it. A later document that does not mention an item does not close it.
          </p>
          <ul className="space-y-3">
            {open.map(o => (
              <li key={o.key} className="rounded-xl border border-slate-200 bg-white p-3">
                <p className="text-xs font-semibold text-slate-700">{SOURCE_NOTE[o.source] ?? o.sourceLabel}</p>
                <p className="mt-1 text-sm text-slate-900">{o.text}</p>
                <p className="mt-1 text-[11px] text-slate-500">
                  {o.documentName}{placeText(o.page, o.paragraph) && `, ${placeText(o.page, o.paragraph)}`}
                  {o.dueDate && ` · Date: ${o.dueDate}${o.upcoming ? " (upcoming)" : ""}`}
                </p>
                {o.quote && <blockquote className="mt-2 border-l-2 border-slate-300 pl-2 text-xs text-slate-700">“{o.quote}”</blockquote>}
                <p className="mt-2 text-[11px] font-medium text-slate-600">
                  Your status: {o.parentStatus ? STATUS_LABEL[o.parentStatus] : "Not yet marked"}
                </p>
                <div className="mt-2 flex flex-wrap gap-2">
                  {PARENT_STATUSES.map(s => (
                    <button key={s} type="button" aria-pressed={o.parentStatus === s} onClick={() => void setStatus(o.itemId, s)}
                      className={`rounded-lg border px-2 py-1 text-[11px] ${o.parentStatus === s ? "border-slate-800 bg-slate-800 text-white" : "border-slate-300 text-slate-700"}`}>
                      {STATUS_LABEL[s]}
                    </button>
                  ))}
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
