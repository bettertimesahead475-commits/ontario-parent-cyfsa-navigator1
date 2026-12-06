/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Conversation list for the legal assistant: open, rename and delete. Deleting asks for a second press.
 */
import { useState } from "react";

export interface HistorySession { id: string; title: string | null; updatedAt: string }

interface Props {
  sessions: HistorySession[];
  activeId: string | null;
  error: string | null;
  onOpen: (id: string) => void;
  onRename: (id: string, title: string) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
}

export default function LegalChatHistory({ sessions, activeId, error, onOpen, onRename, onDelete }: Props) {
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [confirming, setConfirming] = useState<string | null>(null);

  return (
    <section aria-labelledby="legal-chat-history-title" className="rounded-md border border-slate-200 bg-white p-4">
      <h2 id="legal-chat-history-title" className="text-sm font-semibold text-slate-900">Previous conversations</h2>
      {error && <p role="alert" className="mt-2 text-sm text-red-700">{error}</p>}
      {sessions.length === 0 && !error && <p className="mt-2 text-sm text-slate-600">No saved conversations yet.</p>}
      <ul className="mt-2 space-y-2">
        {sessions.map((s) => (
          <li key={s.id} className="rounded-md border border-slate-100 p-2">
            {editing === s.id ? (
              <form className="flex flex-wrap items-center gap-2" onSubmit={async (e) => {
                e.preventDefault();
                if (!draft.trim()) return;
                await onRename(s.id, draft.trim());
                setEditing(null);
              }}>
                <label className="sr-only" htmlFor={`rename-${s.id}`}>New name</label>
                <input id={`rename-${s.id}`} value={draft} maxLength={60} onChange={(e) => setDraft(e.target.value)}
                  className="min-h-11 flex-1 rounded-md border border-slate-300 px-2 py-1 text-sm" />
                <button type="submit" className="min-h-11 rounded-md bg-brand-600 px-3 py-1 text-sm text-white">Save</button>
                <button type="button" onClick={() => setEditing(null)} className="min-h-11 rounded-md border border-slate-300 px-3 py-1 text-sm">Cancel</button>
              </form>
            ) : (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <button type="button" onClick={() => onOpen(s.id)} aria-current={activeId === s.id ? "true" : undefined}
                  className="min-h-11 flex-1 text-left text-sm font-medium text-slate-900 hover:underline">
                  {s.title || "Untitled conversation"}
                </button>
                <div className="flex gap-2">
                  <button type="button" onClick={() => { setEditing(s.id); setDraft(s.title || ""); setConfirming(null); }}
                    className="min-h-11 rounded-md border border-slate-300 px-3 py-1 text-xs">Rename</button>
                  {confirming === s.id ? (
                    <button type="button" onClick={async () => { await onDelete(s.id); setConfirming(null); }}
                      className="min-h-11 rounded-md bg-red-700 px-3 py-1 text-xs text-white">Confirm delete</button>
                  ) : (
                    <button type="button" onClick={() => setConfirming(s.id)}
                      className="min-h-11 rounded-md border border-red-300 px-3 py-1 text-xs text-red-800">Delete</button>
                  )}
                </div>
              </div>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
