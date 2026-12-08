import { Fragment, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { onAuthStateChanged } from "firebase/auth";
import { useSearch } from "wouter";
import { auth } from "../utils/firebase";
import { apiFetch } from "../utils/api";
import { readLocalSelectedCase } from "../utils/caseWorkspace/localWorkspace";
import LegalChatPanel from "./LegalChatPanel";
import WorkspaceLegalReviewPanel from "./WorkspaceLegalReviewPanel";

const activeOwner = () => auth.currentUser?.uid ?? null;
const subscribe = (change: () => void) => onAuthStateChanged(auth, change);
type OwnedCase = { id: string; title: string };

function CaseChooser({ owner, general }: { owner: string; general: ReactNode }) {
  const [cases, setCases] = useState<OwnedCase[] | null>(null);
  const [caseId, setCaseId] = useState("");
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const current = () => !controller.signal.aborted && activeOwner() === owner;
    void (async () => {
      try {
        const res = await apiFetch("/api/workspace/cases", { signal: controller.signal });
        const body = await res.json().catch(() => null);
        if (!res.ok || !Array.isArray(body?.items)) throw new Error("CASE_LIST_UNAVAILABLE");
        if (!current()) return;
        const owned = (body.items as unknown[]).flatMap(item => {
          if (!item || typeof item !== "object") return [];
          const row = item as Record<string, unknown>;
          return typeof row.id === "string" && row.id ? [{ id: row.id, title: typeof row.title === "string" ? row.title : "Untitled case" }] : [];
        });
        const previous = readLocalSelectedCase(owner);
        setCaseId(owned.some(c => c.id === previous) ? previous! : owned.length === 1 ? owned[0].id : "");
        setCases(owned);
      } catch {
        if (current()) { setFailed(true); setCases([]); }
      }
    })();
    return () => controller.abort();
  }, [owner]);

  return <main className="mx-auto w-full max-w-5xl space-y-3 px-3 py-4 sm:px-6">
    <div className="rounded-xl border border-slate-200 bg-white p-4">
      <label className="block font-semibold">
        Case to discuss
        <select className="mt-1 block w-full rounded border border-slate-300 p-2" value={caseId} disabled={cases === null}
          onChange={e => setCaseId(e.target.value)}>
          <option value="">General question without a case</option>
          {cases?.map(c => <option key={c.id} value={c.id}>{c.title}</option>)}
        </select>
      </label>
      <p className="mt-2 text-sm text-slate-600">
        {cases === null ? "Finding your cases…" : failed ? "Your cases could not be loaded. You can still ask a general question." :
          "Choose a case to see its documents and analysis notes from this browser. Nothing is sent unless you choose what to share."}
      </p>
      <a className="mt-2 inline-block underline" href="/case-workspace">Open your Parent Case Binder</a>
    </div>
    {cases !== null && (caseId ? <Fragment key={caseId}><WorkspaceLegalReviewPanel caseId={caseId} /></Fragment> : general)}
  </main>;
}

export default function LegalAssistantPage() {
  const owner = useSyncExternalStore(subscribe, activeOwner, () => null);
  const generalOnly = new URLSearchParams(useSearch()).get("scope") === "general";
  if (generalOnly) {
    return <main>
      <p className="mx-auto max-w-4xl px-3 pt-4 text-sm text-slate-600">
        General questions only. No Binder files, case brief notes, or case-review conversation will be sent.
        {" "}<a className="underline" href="/legal-chat">Return to case chat</a>
      </p>
      <LegalChatPanel generalOnly />
    </main>;
  }
  if (import.meta.env.VITE_LEGAL_CHAT_CASE_REVIEW_ENABLED !== "true" || !owner) return <main><LegalChatPanel /></main>;
  return <Fragment key={owner}><CaseChooser owner={owner} general={<LegalChatPanel />} /></Fragment>;
}
