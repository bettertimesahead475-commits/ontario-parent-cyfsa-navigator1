/**
 * Conversation list for the Navigator assistant: search, newest-first groups, open, rename, delete and new chat.
 * A sidebar on wide screens and a slide-over drawer on phones.
 */
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Check, FolderOpen, MessageSquarePlus, Pencil, Search, Trash2, X } from "lucide-react";
import { groupSessions } from "../../../shared/navigator-ai/history";

export type HistorySession = { id: string; title: string | null; caseId: string | null; updatedAt: string };

export interface NavigatorHistoryProps {
  sessions: HistorySession[] | null;
  activeId: string | null;
  query: string;
  onQuery: (q: string) => void;
  onOpen: (id: string) => void;
  onNew: () => void;
  onRename: (id: string, title: string) => Promise<boolean>;
  onDelete: (id: string) => Promise<boolean>;
  caseTitles: Record<string, string>;
  error: string | null;
  disabled?: boolean;
  onClose?: () => void;
}

export default function NavigatorHistory(p: NavigatorHistoryProps) {
  const [renaming, setRenaming] = useState<{ id: string; title: string } | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const renameRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => { if (renaming) renameRef.current?.focus(); }, [renaming?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const saveRename = async () => {
    if (!renaming) return;
    const title = renaming.title.trim();
    if (title && (await p.onRename(renaming.id, title))) setRenaming(null);
  };
  const onRenameKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") { e.preventDefault(); void saveRename(); }
    if (e.key === "Escape") setRenaming(null);
  };
  const groups = p.sessions ? groupSessions(p.sessions) : [];

  return <nav aria-label="Conversation history" className="flex h-full min-h-0 flex-col gap-2">
    <div className="flex items-center gap-2">
      <button type="button" onClick={p.onNew} disabled={p.disabled} className="inline-flex flex-1 items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-50">
        <MessageSquarePlus className="h-4 w-4" aria-hidden="true" /> New conversation
      </button>
      {p.onClose && <button type="button" onClick={p.onClose} aria-label="Close history" className="rounded p-2 hover:bg-slate-100"><X className="h-4 w-4" /></button>}
    </div>
    <label className="relative block">
      <span className="sr-only">Search conversations</span>
      <Search className="pointer-events-none absolute left-2 top-2.5 h-4 w-4 text-slate-400" aria-hidden="true" />
      <input type="search" value={p.query} onChange={(e) => p.onQuery(e.target.value.slice(0, 100))} placeholder="Search conversations"
        aria-label="Search conversations" className="w-full rounded-lg border border-slate-300 bg-white py-2 pl-8 pr-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500" />
    </label>
    {p.error && <p role="status" className="text-xs text-amber-800">{p.error}</p>}
    <div className="min-h-0 flex-1 overflow-y-auto pr-1">
      {p.sessions === null ? <p className="px-1 py-2 text-sm text-slate-500">Loading conversations…</p>
        : p.sessions.length === 0 ? <p className="px-1 py-2 text-sm text-slate-500">{p.query.trim() ? "No conversations match." : "No saved conversations yet."}</p>
        : groups.map((g) => <section key={g.label} aria-label={g.label} className="mb-3">
            <h3 className="px-1 pb-1 text-[11px] font-semibold uppercase tracking-wide text-slate-500">{g.label}</h3>
            <ul className="space-y-0.5">
              {g.items.map((s) => {
                const title = s.title?.trim() || "Untitled conversation";
                const active = s.id === p.activeId;
                return <li key={s.id} className={`group rounded-lg ${active ? "bg-brand-50 ring-1 ring-brand-200" : "hover:bg-slate-100"}`}>
                  {renaming?.id === s.id
                    ? <div className="flex items-center gap-1 p-1">
                        <input ref={renameRef} aria-label="Conversation title" value={renaming.title} maxLength={60} onKeyDown={onRenameKey}
                          onChange={(e) => setRenaming({ id: s.id, title: e.target.value })} className="min-w-0 flex-1 rounded border border-slate-300 px-2 py-1 text-sm" />
                        <button type="button" aria-label="Save title" onClick={() => void saveRename()} className="rounded p-1 text-green-700 hover:bg-green-50"><Check className="h-4 w-4" /></button>
                        <button type="button" aria-label="Cancel rename" onClick={() => setRenaming(null)} className="rounded p-1 hover:bg-slate-200"><X className="h-4 w-4" /></button>
                      </div>
                    : confirming === s.id
                    ? <div className="flex items-center gap-2 p-2 text-sm" role="group" aria-label={`Delete ${title}?`}>
                        <span className="flex-1 text-red-800">Delete this conversation?</span>
                        <button type="button" onClick={async () => { if (await p.onDelete(s.id)) setConfirming(null); }} className="rounded bg-red-600 px-2 py-0.5 text-white">Delete</button>
                        <button type="button" onClick={() => setConfirming(null)} className="rounded border border-slate-300 px-2 py-0.5">Keep</button>
                      </div>
                    : <div className="flex items-center">
                        <button type="button" onClick={() => p.onOpen(s.id)} disabled={p.disabled} aria-current={active ? "page" : undefined}
                          className="min-w-0 flex-1 px-2 py-2 text-left text-sm disabled:opacity-60">
                          <span className="block truncate text-slate-800">{title}</span>
                          {s.caseId && <span className="mt-0.5 flex items-center gap-1 truncate text-[11px] text-slate-500"><FolderOpen className="h-3 w-3" aria-hidden="true" />{p.caseTitles[s.caseId] ?? "Case"}</span>}
                        </button>
                        <span className="flex shrink-0 opacity-100 md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100">
                          <button type="button" aria-label={`Rename ${title}`} onClick={() => setRenaming({ id: s.id, title: s.title ?? "" })} className="rounded p-1.5 text-slate-500 hover:bg-slate-200"><Pencil className="h-3.5 w-3.5" /></button>
                          <button type="button" aria-label={`Delete ${title}`} onClick={() => setConfirming(s.id)} className="rounded p-1.5 text-red-700 hover:bg-red-50"><Trash2 className="h-3.5 w-3.5" /></button>
                        </span>
                      </div>}
                </li>;
              })}
            </ul>
          </section>)}
    </div>
  </nav>;
}
