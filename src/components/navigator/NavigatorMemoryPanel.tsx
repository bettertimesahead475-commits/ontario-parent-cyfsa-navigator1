/**
 * What the assistant remembers for this case. Each note shows who it comes from, how far it is verified, the parent's
 * own words, and any conflict. The parent can confirm, correct (keeping the earlier version as history) and delete.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { AlertTriangle, Check, CheckCircle2, History, Pencil, Trash2, X } from "lucide-react";
import { apiFetch } from "../../utils/api";

export type MemoryNote = {
  id: string; caseId: string | null; category: string; content: string; assertion: string; attributedTo: string | null;
  confidence: number; verification: string; status: string; source: string; sourceQuote: string | null;
  sourceSessionId: string | null; supportingDocumentIds: string[]; supersedes: string | null; supersededBy: string | null;
  conflictsWith: string[]; version: number; createdAt: string; updatedAt: string;
};

const CATEGORY_LABELS: Record<string, string> = {
  court_date: "Court date", deadline: "Deadline", court_order: "Court order", custody_access: "Custody & access",
  protection_finding: "Protection finding", legal_obligation: "Obligation", safety_restriction: "Safety restriction",
  person: "Person", child: "Child", event: "Event", document: "Document", preference: "Preference", goal: "Goal", fact: "Note",
};
const CONSEQUENTIAL = new Set(["court_date", "deadline", "court_order", "custody_access", "protection_finding", "legal_obligation", "safety_restriction"]);

export function memoryStatusLabel(n: Pick<MemoryNote, "assertion" | "attributedTo" | "verification">): string {
  if (n.assertion === "question") return "You asked about this; not confirmed";
  if (n.assertion === "allegation") return `Claimed by ${n.attributedTo ?? "someone else"}`;
  if (n.assertion === "disputed") return `Claimed by ${n.attributedTo ?? "someone else"}; you dispute it`;
  if (n.verification === "document_supported") return "Matches your case documents";
  if (n.verification === "user_confirmed") return "Confirmed by you";
  if (n.verification === "needs_confirmation") return "Please confirm";
  return n.assertion === "belief" ? "You weren't certain" : "You told Navigator";
}

/** A saved court date and a proposed cancellation or move of it, waiting for the parent. */
const courtChange = (m: Pick<MemoryNote, "category">, conflicts: ReadonlyArray<Pick<MemoryNote, "category">>) =>
  m.category === "court_date" || conflicts.some((c) => c.category === "court_date");

export default function NavigatorMemoryPanel({ caseId, refreshKey, onClose }: { caseId: string | null; refreshKey: number; onClose: () => void }) {
  const [items, setItems] = useState<MemoryNote[] | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const [historyFor, setHistoryFor] = useState<string | null>(null);
  const caseQuery = caseId ? `case_id=${encodeURIComponent(caseId)}` : "";

  const load = useCallback(async () => {
    try {
      const res = await apiFetch(`/api/v2/navigator-memory?history=true${caseQuery ? `&${caseQuery}` : ""}`);
      const body = await res.json().catch(() => null);
      if (!res.ok) { setItems([]); setMessage(body?.message ?? "Memory is not available."); return; }
      setItems(Array.isArray(body?.items) ? body.items : []);
      setMessage(null);
    } catch {
      setItems([]); setMessage("Memory could not be loaded.");
    }
  }, [caseQuery]);

  useEffect(() => { void load(); }, [load, refreshKey]);

  const active = useMemo(() => (items ?? []).filter((m) => m.status === "active")
    .sort((a, b) => Number(CONSEQUENTIAL.has(b.category)) - Number(CONSEQUENTIAL.has(a.category)) || b.updatedAt.localeCompare(a.updatedAt)), [items]);
  const byId = useMemo(() => new Map((items ?? []).map((m) => [m.id, m])), [items]);
  const earlierVersions = (m: MemoryNote) => {
    const out: MemoryNote[] = [];
    // A confirmed court-date change does not name the date it replaced; the replaced date names it instead.
    const previous = (n: MemoryNote) => (n.supersedes ? byId.get(n.supersedes) : undefined)
      ?? (items ?? []).find((x) => x.supersededBy === n.id && x.id !== n.id);
    let cur = previous(m);
    while (cur && out.length < 10 && cur.id !== m.id && !out.includes(cur)) { out.push(cur); cur = previous(cur); }
    return out;
  };

  const patch = async (payload: Record<string, unknown>) => {
    const res = await apiFetch("/api/v2/navigator-memory", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...payload, case_id: caseId }) });
    if (res.ok) { setEditing(null); void load(); } else setMessage((await res.json().catch(() => null))?.message ?? "That change was not saved.");
  };
  const remove = async (id: string) => {
    const res = await apiFetch(`/api/v2/navigator-memory?id=${encodeURIComponent(id)}`, { method: "DELETE" });
    if (res.ok) void load(); else setMessage((await res.json().catch(() => null))?.message ?? "That note was not deleted.");
  };
  const scope = caseId ? "for this case" : "in your general notes";
  const removeAll = async () => {
    if (!window.confirm(`Forget everything the assistant remembers ${scope}, including earlier versions and your quoted words?`)) return;
    const res = await apiFetch(`/api/v2/navigator-memory?all=true${caseQuery ? `&${caseQuery}` : ""}`, { method: "DELETE" });
    const body = await res.json().catch(() => null);
    if (!res.ok) { setMessage(body?.message ?? "The notes were not deleted."); return; }
    await load();
    setMessage(body?.deleted ? "Everything was forgotten." : "Nothing was saved, so there was nothing to forget.");
  };

  return <aside aria-label="What the assistant remembers" className="rounded-xl border border-slate-200 bg-white p-3 text-sm shadow-sm">
    <div className="flex items-center justify-between">
      <h2 className="font-semibold text-slate-900">What Navigator remembers</h2>
      <button type="button" onClick={onClose} aria-label="Close memory" className="rounded p-1 hover:bg-slate-100"><X className="h-4 w-4" /></button>
    </div>
    <p className="mt-1 text-xs text-slate-600">Notes from what you told Navigator. They are not checked against court records unless marked as matching your documents. Always check dates and orders against your court papers.</p>
    {message && <p role="status" className="mt-2 text-xs text-amber-700">{message}</p>}
    {items === null ? <p className="mt-2 text-slate-500">Loading…</p> : active.length === 0 ? <p className="mt-2 text-slate-500">Nothing saved yet.</p> :
      <ul className="mt-2 space-y-2">
        {active.map((m) => {
          const conflicts = m.conflictsWith.map((id) => byId.get(id)).filter((x): x is MemoryNote => Boolean(x && x.status === "active"));
          const earlier = earlierVersions(m);
          const needsAction = m.verification === "needs_confirmation" || conflicts.length > 0;
          return <li key={m.id} data-testid="memory-note" className={`rounded border p-2 ${needsAction ? "border-amber-300 bg-amber-50/40" : "border-slate-200"}`}>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] font-semibold uppercase tracking-wide">
              <span className={CONSEQUENTIAL.has(m.category) ? "text-indigo-700" : "text-slate-500"}>{CATEGORY_LABELS[m.category] ?? "Note"}</span>
              <span className={needsAction ? "text-amber-800" : m.verification === "document_supported" ? "text-green-700" : "text-slate-500"}>{memoryStatusLabel(m)}</span>
            </div>
            {editing?.id === m.id
              ? <div className="mt-1 flex gap-1">
                  <input aria-label="Edit note" className="flex-1 rounded border border-slate-300 px-2 py-1" value={editing.text} maxLength={400} onChange={(e) => setEditing({ id: m.id, text: e.target.value })} />
                  <button type="button" aria-label="Save note" onClick={() => patch({ id: m.id, content: editing.text })} className="rounded p-1 text-green-700 hover:bg-green-50"><Check className="h-4 w-4" /></button>
                  <button type="button" aria-label="Cancel" onClick={() => setEditing(null)} className="rounded p-1 hover:bg-slate-100"><X className="h-4 w-4" /></button>
                </div>
              : <div className="mt-1 flex items-start gap-2">
                  <p className="flex-1 text-slate-800">{m.content}</p>
                  {(m.verification === "needs_confirmation" || conflicts.length > 0) && m.assertion !== "question" &&
                    <button type="button" aria-label={`Confirm note: ${m.content}`} title="This is correct" onClick={() => patch({ id: m.id, action: "confirm" })} className="rounded p-1 text-green-700 hover:bg-green-50"><CheckCircle2 className="h-4 w-4" /></button>}
                  <button type="button" aria-label={`Edit note: ${m.content}`} onClick={() => setEditing({ id: m.id, text: m.content })} className="rounded p-1 hover:bg-slate-100"><Pencil className="h-4 w-4" /></button>
                  {earlier.length > 0 && <button type="button" aria-label={`Earlier versions of: ${m.content}`} aria-expanded={historyFor === m.id} onClick={() => setHistoryFor(historyFor === m.id ? null : m.id)} className="rounded p-1 hover:bg-slate-100"><History className="h-4 w-4" /></button>}
                  <button type="button" aria-label={`Delete note: ${m.content}`} onClick={() => remove(m.id)} className="rounded p-1 text-red-700 hover:bg-red-50"><Trash2 className="h-4 w-4" /></button>
                </div>}
            {conflicts.length > 0 && <p className="mt-1 flex items-start gap-1 text-xs text-amber-800"><AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />{courtChange(m, conflicts)
              ? <>Needs confirmation: a change to this court date is waiting ({conflicts.map((c) => `“${c.content}”`).join(", ")}). Confirm the one that is right.</>
              : <>Conflicts with: {conflicts.map((c) => `“${c.content}”`).join(", ")}. Confirm the one that is right.</>}</p>}
            {m.sourceQuote && m.sourceQuote !== m.content && <p className="mt-1 text-xs text-slate-500">Your words: “{m.sourceQuote}”</p>}
            {historyFor === m.id && <ul aria-label="Earlier versions" className="mt-1 space-y-0.5 border-l-2 border-slate-200 pl-2 text-xs text-slate-500">
              {earlier.map((e) => <li key={e.id}><span className="line-through">{e.content}</span> <span>({new Date(e.updatedAt).toLocaleDateString()})</span></li>)}
            </ul>}
          </li>;
        })}
      </ul>}
    {/* Always offered once loaded: earlier versions and quotes can remain when no note is active, or when loading failed. */}
    {items !== null && <button type="button" onClick={removeAll} className="mt-3 text-xs text-red-700 underline">Forget everything {scope}</button>}
  </aside>;
}
