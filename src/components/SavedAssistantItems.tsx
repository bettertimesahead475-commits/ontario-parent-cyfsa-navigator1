import React, { useEffect, useState } from "react";
import { apiFetch, safeReadJson } from "../utils/api";
import { ITEM_SECTIONS, type CaseItem } from "./CaseItemsPanel";

/**
 * What the parent saved to this case from the Case Assistant (for example a question for their lawyer), grouped under
 * the same plain-English headings as the rest of the case. These are the only points the Case Assistant stores online;
 * the case files themselves stay in this browser's Binder. Nothing here calls a model.
 */
export default function SavedAssistantItems({ matterId }: { matterId: string }) {
  const [items, setItems] = useState<CaseItem[] | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setItems(null);
    setError(false);
    void (async () => {
      try {
        const res = await apiFetch(`/api/workspace/cases/${encodeURIComponent(matterId)}/items`);
        const body = await safeReadJson(res);
        if (!res.ok) throw new Error("load");
        const all: CaseItem[] = Array.isArray(body?.items) ? body.items : [];
        if (!cancelled) setItems(all.filter(item => item.analysisId === "assistant-chat"));
      } catch {
        if (!cancelled) setError(true);
      }
    })();
    return () => { cancelled = true; };
  }, [matterId]);

  if (error) {
    return <p className="mb-6 text-xs text-slate-600">What you saved from the Case Assistant could not be loaded just now. It is still saved; reload the page to try again.</p>;
  }
  if (!items?.length) return null;

  return (
    <section aria-label="Saved from the Case Assistant" className="mb-6 rounded-xl border border-slate-200 bg-white p-4 space-y-4">
      <p className="text-xs text-slate-600">Saved from the Case Assistant after you confirmed each one.</p>
      {ITEM_SECTIONS.map(({ kind, heading }) => {
        const group = items.filter(item => item.kind === kind);
        if (!group.length) return null;
        return (
          <div key={kind} className="space-y-2">
            <h2 className="text-sm font-semibold text-slate-900">{heading}</h2>
            <ul className="space-y-2">
              {group.map(item => (
                <li key={item.id} className="rounded border border-slate-200 p-3 text-sm">
                  <p className="font-medium text-slate-900">{item.title}</p>
                  {item.description && <p className="text-slate-700">{item.description}</p>}
                  {item.quote && <blockquote className="mt-1 border-l-2 border-slate-300 pl-2 text-xs text-slate-600">“{item.quote}”</blockquote>}
                </li>
              ))}
            </ul>
          </div>
        );
      })}
    </section>
  );
}
