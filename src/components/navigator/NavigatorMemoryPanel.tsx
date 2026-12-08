/** What the assistant remembers for this case: the parent can read, correct and delete every note. */
import { useCallback, useEffect, useState } from "react";
import { Pencil, Trash2, X, Check } from "lucide-react";
import { apiFetch } from "../../utils/api";

type Item = { id: string; kind: string; content: string; source: string; updatedAt: string };

export default function NavigatorMemoryPanel({ caseId, refreshKey, onClose }: { caseId: string | null; refreshKey: number; onClose: () => void }) {
  const [items, setItems] = useState<Item[] | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const query = caseId ? `?case_id=${encodeURIComponent(caseId)}` : "";

  const load = useCallback(async () => {
    try {
      const res = await apiFetch(`/api/v2/navigator-memory${query}`);
      const body = await res.json().catch(() => null);
      if (!res.ok) { setItems([]); setMessage(body?.message ?? "Memory is not available."); return; }
      setItems(Array.isArray(body?.items) ? body.items : []);
      setMessage(null);
    } catch {
      setItems([]); setMessage("Memory could not be loaded.");
    }
  }, [query]);

  useEffect(() => { void load(); }, [load, refreshKey]);

  const save = async () => {
    if (!editing) return;
    const res = await apiFetch("/api/v2/navigator-memory", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: editing.id, content: editing.text }) });
    if (res.ok) { setEditing(null); void load(); } else setMessage((await res.json().catch(() => null))?.message ?? "That change was not saved.");
  };
  const remove = async (id: string) => {
    const res = await apiFetch(`/api/v2/navigator-memory?id=${encodeURIComponent(id)}`, { method: "DELETE" });
    if (res.ok) void load(); else setMessage("That note was not deleted.");
  };
  const removeAll = async () => {
    if (!window.confirm("Forget everything the assistant remembers for this case?")) return;
    const res = await apiFetch(`/api/v2/navigator-memory?all=true${caseId ? `&case_id=${encodeURIComponent(caseId)}` : ""}`, { method: "DELETE" });
    if (res.ok) void load(); else setMessage("The notes were not deleted.");
  };

  return <aside aria-label="What the assistant remembers" className="rounded-xl border border-slate-200 bg-white p-3 text-sm shadow-sm">
    <div className="flex items-center justify-between">
      <h2 className="font-semibold text-slate-900">What Navigator remembers</h2>
      <button type="button" onClick={onClose} aria-label="Close memory" className="rounded p-1 hover:bg-slate-100"><X className="h-4 w-4" /></button>
    </div>
    <p className="mt-1 text-xs text-slate-600">Only things you told it directly, like a court date or your lawyer's name. You can change or delete any note.</p>
    {message && <p role="status" className="mt-2 text-xs text-amber-700">{message}</p>}
    {items === null ? <p className="mt-2 text-slate-500">Loading…</p> : items.length === 0 ? <p className="mt-2 text-slate-500">Nothing saved yet.</p> :
      <ul className="mt-2 space-y-2">
        {items.map((m) => <li key={m.id} className="rounded border border-slate-200 p-2">
          <span className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">{m.kind}</span>
          {editing?.id === m.id
            ? <div className="mt-1 flex gap-1">
                <input aria-label="Edit note" className="flex-1 rounded border border-slate-300 px-2 py-1" value={editing.text} maxLength={400} onChange={(e) => setEditing({ id: m.id, text: e.target.value })} />
                <button type="button" aria-label="Save note" onClick={save} className="rounded p-1 text-green-700 hover:bg-green-50"><Check className="h-4 w-4" /></button>
                <button type="button" aria-label="Cancel" onClick={() => setEditing(null)} className="rounded p-1 hover:bg-slate-100"><X className="h-4 w-4" /></button>
              </div>
            : <div className="mt-1 flex items-start gap-2">
                <p className="flex-1 text-slate-800">{m.content}</p>
                <button type="button" aria-label={`Edit note: ${m.content}`} onClick={() => setEditing({ id: m.id, text: m.content })} className="rounded p-1 hover:bg-slate-100"><Pencil className="h-4 w-4" /></button>
                <button type="button" aria-label={`Delete note: ${m.content}`} onClick={() => remove(m.id)} className="rounded p-1 text-red-700 hover:bg-red-50"><Trash2 className="h-4 w-4" /></button>
              </div>}
        </li>)}
      </ul>}
    {items && items.length > 0 && <button type="button" onClick={removeAll} className="mt-3 text-xs text-red-700 underline">Forget everything for this case</button>}
  </aside>;
}
