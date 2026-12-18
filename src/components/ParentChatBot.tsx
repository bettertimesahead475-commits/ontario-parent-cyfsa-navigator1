import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { onAuthStateChanged } from "firebase/auth";
import { Link } from "wouter";
import {
  MessageSquare, X, Send, FolderOpen, Trash2, Scale, HelpCircle, ChevronUp, ChevronDown, Check,
  BookmarkPlus, FileText, AlertTriangle, ExternalLink,
} from "lucide-react";
import { motion, AnimatePresence } from "motion/react";
import { apiFetch, safeReadJson } from "../utils/api";
import { auth } from "../utils/firebase";
import { getUserKey } from "../utils/storage";
import { useAccountStorage } from "../hooks/useAccountStorage";
import { browserSyncStorage, readSelectedCaseId, writeSelectedCaseId } from "../utils/caseWorkspace/syncClient";
import {
  ASSISTANT_DISCLAIMER,
  ASSISTANT_SAVE_KINDS,
  type AssistantSource,
  type AssistantSuggestion,
} from "../../shared/caseAssistant";
import {
  askCaseAssistant,
  deviceMaterialFrom,
  saveSuggestionToCase,
  splitCitations,
  withoutOtherCases,
  type DeviceMaterial,
} from "../utils/caseAssistantClient";
import { listAllBrowserWorkspaceDocuments } from "../utils/caseWorkspace/localWorkspace";
import { currentQueueOwner } from "../utils/caseWorkspace/durableQueue";

interface ChatMessage {
  id: string;
  sender: "user" | "ai";
  text: string;
  timestamp: string;
  sources?: AssistantSource[];
  suggestions?: AssistantSuggestion[];
  /** False when no document or finding matched the question, so the answer is general information only. */
  grounded?: boolean;
  error?: boolean;
}

interface CaseOption { id: string; title: string }

type SaveState =
  | { status: "confirm" }
  | { status: "saving" }
  | { status: "saved"; duplicate: boolean; caseTitle: string }
  | { status: "error"; message: string };

const LEGACY_MESSAGES_KEY = "OPA_CASE_ASSISTANT_MESSAGES";
/** One conversation per case, so a case's answers, citations and history never show in another case. */
const THREADS_KEY = "OPA_CASE_ASSISTANT_THREADS";
const NO_CASE = "no-case";
type Threads = Record<string, ChatMessage[]>;

/** The older single conversation was not tied to a case, so it becomes the "no case" conversation. */
function legacyThreads(): Threads {
  try {
    const uid = auth.currentUser?.uid;
    const raw = uid ? localStorage.getItem(`${LEGACY_MESSAGES_KEY}_${uid}`) : null;
    const old = raw ? JSON.parse(raw) : null;
    return Array.isArray(old) && old.length ? { [NO_CASE]: old as ChatMessage[] } : {};
  } catch {
    return {};
  }
}
const stamp = () => new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

const welcomeMessage = (): ChatMessage => ({
  id: "assistant-welcome",
  sender: "ai",
  text:
    "Hi, I'm your **Case Assistant**, an AI you can talk to about anything: your case, Ontario child protection law, writing a letter, or just what's on your mind.\n\n" +
    "When a question is about your case, I read the documents you analysed in the **Document Analyzer** and the ones saved in your **case workspace**, plus the Ontario law library. I show where each answer comes from and tell you when your documents don't cover something. When I find a question for your lawyer, a date, or something that doesn't add up, you can save it to your case with one tap.\n\n" +
    "What would you like to talk about?",
  timestamp: stamp(),
});

function readOrganizedFiles(): unknown {
  try {
    const raw = localStorage.getItem(getUserKey("OPA_DOC_ANALYZER_PROGRESS") || "OPA_DOC_ANALYZER_PROGRESS");
    return raw ? JSON.parse(raw)?.organizedFiles : null;
  } catch {
    return null;
  }
}

/** This device's files for a question about one case. If the Binder cannot be read, no device file is sent. */
async function materialForCase(material: DeviceMaterial, caseId: string | null): Promise<DeviceMaterial> {
  if (!caseId) return material;
  const owner = currentQueueOwner();
  if (!owner) return material;
  try {
    return withoutOtherCases(material, await listAllBrowserWorkspaceDocuments(owner), caseId);
  } catch {
    return { documents: [], findings: [], unreadable: material.unreadable };
  }
}

/** The server appends the disclaimer to every answer; show it as its own line rather than inside the text. */
function splitDisclaimer(text: string): { body: string; hasDisclaimer: boolean } {
  const trimmed = text.trim();
  if (trimmed.endsWith(ASSISTANT_DISCLAIMER)) {
    return { body: trimmed.slice(0, -ASSISTANT_DISCLAIMER.length).trim(), hasDisclaimer: true };
  }
  return { body: trimmed, hasDisclaimer: false };
}

/**
 * "floating": the round button and pop-up panel shown on every page.
 * "page": the same assistant laid out inside a page (the Legal Assistant page), always open, with no button.
 */
export type CaseAssistantVariant = "floating" | "page";

export default function ParentChatBot({ variant = "floating" }: { variant?: CaseAssistantVariant } = {}) {
  const isPage = variant === "page";
  const [isOpenState, setIsOpen] = useState(false);
  const isOpen = isPage || isOpenState;
  const [clearConfirm, setClearConfirm] = useState(false);
  const [uid, setUid] = useState<string | null>(() => auth.currentUser?.uid ?? null);
  const [cases, setCases] = useState<CaseOption[]>([]);
  const [casesState, setCasesState] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [caseId, setCaseId] = useState<string | null>(() => readSelectedCaseId(browserSyncStorage));
  const [material, setMaterial] = useState<DeviceMaterial>(() => deviceMaterialFrom(readOrganizedFiles()));
  const [threads, setThreads] = useAccountStorage<Threads>(THREADS_KEY, legacyThreads);
  const [input, setInput] = useState("");
  // Questions still waiting for an answer, by case. A pending answer belongs to the case it was asked in.
  const [pending, setPending] = useState<Record<string, boolean>>({});
  const pendingRef = useRef<Record<string, boolean>>({});
  // The latest selection and conversations, for a question that waited for the case list.
  const view = useRef({ caseId, threads });
  view.current = { caseId, threads };
  const [showFilesList, setShowFilesList] = useState(false);
  const [openSources, setOpenSources] = useState<Record<string, boolean>>({});
  const [saveStates, setSaveStates] = useState<Record<string, SaveState>>({});
  const messagesEndRef = useRef<HTMLDivElement>(null);

  // Escape always closes the panel, even if the close button is hidden on a small screen.
  useEffect(() => {
    if (!isOpen || isPage) return;
    const onKeyDown = (e: KeyboardEvent) => { if (e.key === "Escape") setIsOpen(false); };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isOpen, isPage]);

  useEffect(() => onAuthStateChanged(auth, (user) => setUid(user?.uid ?? null)), []);

  // Documents analysed on this device; refreshed whenever the analyzer saves progress.
  useEffect(() => {
    const refresh = () => setMaterial(deviceMaterialFrom(readOrganizedFiles()));
    refresh();
    window.addEventListener("opa-doc-analyzer-progress-updated", refresh);
    return () => window.removeEventListener("opa-doc-analyzer-progress-updated", refresh);
  }, [uid]);

  // The signed-in parent's own cases, loaded when the panel opens.
  // A question asked while the list is still loading waits for it, so it goes to the case the panel then shows.
  const casesLoad = useRef<Promise<string | null> | null>(null);
  const loadCases = useCallback(async () => {
    if (!uid) { setCases([]); setCasesState("idle"); return; }
    let done!: (chosen: string | null) => void;
    const loading = new Promise<string | null>((r) => { done = r; });
    casesLoad.current = loading;
    let chosen: string | null = null;
    setCasesState("loading");
    try {
      const res = await apiFetch("/api/review-matters");
      const body = await safeReadJson(res);
      if (!res.ok) throw new Error("cases");
      const items: CaseOption[] = Array.isArray(body?.items)
        ? body.items.filter((c: any) => c && typeof c.id === "string").map((c: any) => ({ id: c.id, title: String(c.title || "Untitled case") }))
        : [];
      setCases(items);
      setCasesState("ready");
      const stored = view.current.caseId || readSelectedCaseId(browserSyncStorage);
      chosen = stored && items.some((c) => c.id === stored) ? stored : items[0]?.id ?? null;
      setCaseId(chosen);
    } catch {
      setCasesState("error");
    } finally {
      if (casesLoad.current === loading) casesLoad.current = null;
      done(chosen);
    }
  }, [uid]);

  useEffect(() => { if (isOpen) void loadCases(); }, [isOpen, loadCases]);

  const activeCase = uid ? cases.find((c) => c.id === caseId) ?? null : null;
  const threadKey = activeCase?.id ?? NO_CASE;
  const messages = threads[threadKey]?.length ? threads[threadKey] : [welcomeMessage()];
  const isQuerying = !!pending[threadKey];
  const appendTo = (key: string, msg: ChatMessage) =>
    setThreads((prev) => {
      const current = prev[key]?.length ? prev[key] : [welcomeMessage()];
      return { ...prev, [key]: [...current, msg] };
    });

  const chooseCase = (id: string) => {
    setCaseId(id);
    writeSelectedCaseId(browserSyncStorage, id);
  };

  useEffect(() => { messagesEndRef.current?.scrollIntoView?.({ behavior: "smooth" }); }, [messages.length, isQuerying, threadKey]);

  const handleSendMessage = async (customQuery?: string) => {
    const queryText = (customQuery || input).trim();
    if (!queryText || isQuerying) return;
    if (!customQuery) setInput("");
    // While the case list loads, wait for it: the question then goes to the case the panel goes on to show.
    const loaded = casesLoad.current ? await casesLoad.current : undefined;
    const key = loaded === undefined ? threadKey : loaded ?? NO_CASE;
    const askedCaseId = key === NO_CASE ? null : key;
    if (pendingRef.current[key]) return;
    const thread = view.current.threads[key];
    const userMsg: ChatMessage = { id: `user-${Date.now()}`, sender: "user", text: queryText, timestamp: stamp() };
    const history = (thread?.length ? thread : [])
      .filter((m) => m.id !== "assistant-welcome" && !m.error && m.text.trim())
      .map((m) => ({ role: m.sender === "user" ? ("user" as const) : ("assistant" as const), content: splitDisclaimer(m.text).body }));
    // Fixed when the question is asked: the answer goes to this case even if the parent switches cases meanwhile.
    appendTo(key, userMsg);
    pendingRef.current = { ...pendingRef.current, [key]: true };
    setPending(pendingRef.current);
    try {
      const result = await askCaseAssistant(apiFetch, {
        query: queryText,
        history,
        caseId: askedCaseId,
        // Files this browser filed under another case are left out here; the server also leaves out any device file
        // that is saved to a different case on the server.
        material: await materialForCase(material, askedCaseId),
      });
      appendTo(key, {
        id: `ai-${Date.now()}`,
        sender: "ai",
        text: result.answer,
        timestamp: stamp(),
        sources: result.sources,
        suggestions: result.suggestions,
        grounded: result.grounded,
      });
    } catch (err: any) {
      appendTo(key, {
        id: `ai-err-${Date.now()}`,
        sender: "ai",
        text: err?.message || "The assistant could not answer just now. Please try again in a moment.",
        timestamp: stamp(),
        error: true,
      });
    } finally {
      const next = { ...pendingRef.current };
      delete next[key];
      pendingRef.current = next;
      setPending(next);
    }
  };

  // The key includes the case, so a save always reports against the case it was written to, even if the
  // parent switches cases while it is in flight or afterwards.
  const handleSave = async (key: string, suggestion: AssistantSuggestion) => {
    // A suggestion is saved only to the case whose conversation it is in.
    const target = activeCase && activeCase.id === key.split(":")[0] ? activeCase : null;
    if (!target) return;
    setSaveStates((s) => ({ ...s, [key]: { status: "saving" } }));
    try {
      const { duplicate } = await saveSuggestionToCase(apiFetch, target.id, suggestion);
      setSaveStates((s) => ({ ...s, [key]: { status: "saved", duplicate, caseTitle: target.title } }));
    } catch (err: any) {
      setSaveStates((s) => ({ ...s, [key]: { status: "error", message: err?.message || "This could not be saved just now." } }));
    }
  };

  // Clearing the chat only clears this conversation. It never signs the parent out or touches their files.
  const handleClearChat = () => {
    if (!clearConfirm) {
      setClearConfirm(true);
      setTimeout(() => setClearConfirm(false), 3000);
      return;
    }
    setClearConfirm(false);
    // Clears only this case's conversation; other cases keep theirs.
    setThreads((prev) => { const next = { ...prev }; delete next[threadKey]; return next; });
    setSaveStates((m) => Object.fromEntries(Object.entries(m).filter(([k]) => !k.startsWith(`${threadKey}:`))));
    setOpenSources({});
  };

  const hasDocuments = material.documents.length > 0;
  const chips = useMemo(() => (hasDocuments || activeCase)
    ? [
        { label: "📅 Key dates in my documents", query: "What are the key dates, deadlines and next steps stated in my documents?" },
        { label: "⚖️ What is CAS concerned about?", query: "What concerns or allegations do my documents describe, and which of them are facts versus claims someone made?" },
        { label: "🔍 Where do they contradict?", query: "Where do my documents contradict each other or leave something out?" },
        { label: "📝 Questions for my lawyer", query: "Based on my documents, what questions should I bring to my lawyer?" },
      ]
    : [
        { label: "🛡️ My rights on home visits", query: "What does the CYFSA generally say about a CAS worker visiting my home?" },
        { label: "⚖️ What must CAS prove?", query: "In general terms, what does CAS have to show a court under section 74 of the CYFSA for a child to be found in need of protection?" },
        { label: "📝 Kinship safety plans", query: "In general, what is a kinship safety plan and what does it usually include?" },
      ], [hasDocuments, activeCase]);

  const renderInline = (text: string, msg: ChatMessage) => {
    const sourceIds = new Set((msg.sources || []).map((s) => s.id));
    return text.split(/\*\*([\s\S]*?)\*\*/g).flatMap((part, partIdx) => {
      if (partIdx % 2 === 1) {
        return [<strong key={`b${partIdx}`} className="font-extrabold text-slate-900 bg-brand-50/60 px-0.5 rounded-sm">{part}</strong>];
      }
      return splitCitations(part).map((piece, i) => {
        if (piece.type === "text") return <React.Fragment key={`t${partIdx}-${i}`}>{piece.value}</React.Fragment>;
        if (!sourceIds.has(piece.id)) return null;
        return (
          <button
            key={`c${partIdx}-${i}`}
            type="button"
            onClick={() => setOpenSources((o) => ({ ...o, [msg.id]: true }))}
            title="Show where this comes from"
            className="inline-flex items-center align-baseline mx-0.5 px-1 rounded bg-brand-50 border border-brand-200 text-[9px] font-mono font-bold text-brand-800 hover:bg-brand-100"
          >
            {piece.id}
          </button>
        );
      });
    });
  };

  const parseMessageText = (text: string, msg: ChatMessage) => text.split("\n").map((line, lineIdx) => {
    const isBullet = /^\s*[-*]\s+/.test(line);
    const displayLine = isBullet ? line.trim().replace(/^[-*]\s+/, "") : line;
    if (isBullet) {
      return <li key={lineIdx} className="ml-4 list-disc pl-1 text-[11.5px] leading-relaxed text-slate-700 mt-1">{renderInline(displayLine, msg)}</li>;
    }
    return <p key={lineIdx} className="text-[11.5px] leading-relaxed text-slate-700 mb-1.5 min-h-[4px]">{renderInline(displayLine, msg)}</p>;
  });

  const renderSuggestion = (msg: ChatMessage, s: AssistantSuggestion, idx: number) => {
    const key = `${threadKey}:${msg.id}:${idx}`;
    const state = saveStates[key];
    const where = [s.documentName, s.page ? `page ${s.page}` : null].filter(Boolean).join(", ");
    return (
      <div key={key} className="rounded-xl border border-amber-200 bg-amber-50/60 p-2.5 space-y-1" data-testid="assistant-suggestion">
        <div className="text-[9px] font-bold uppercase tracking-wider text-amber-800">{ASSISTANT_SAVE_KINDS[s.kind] || s.label}</div>
        <div className="text-[11.5px] font-bold text-slate-900">{s.title}</div>
        {s.details && <p className="text-[11px] leading-snug text-slate-700">{s.details}</p>}
        {s.date && <p className="text-[10.5px] text-slate-600">Date in the document: {s.date}</p>}
        {where && <p className="text-[10px] text-slate-500">From {where}</p>}
        <div className="pt-1">
          {!activeCase ? (
            <p className="text-[10px] text-slate-500 italic">
              {uid ? "Choose or create a case above to save this." : "Sign in and open a case to save this."}
            </p>
          ) : state?.status === "saved" ? (
            <p className="text-[10.5px] font-semibold text-emerald-700 flex items-center gap-1 flex-wrap">
              <Check className="w-3 h-3" />
              {state.duplicate ? `Already in ${state.caseTitle}.` : `Saved to ${state.caseTitle}.`}
              <Link href="/case-workspace" className="underline ml-1 inline-flex items-center gap-0.5">Open case <ExternalLink className="w-2.5 h-2.5" /></Link>
            </p>
          ) : state?.status === "confirm" || state?.status === "saving" ? (
            <div className="flex flex-wrap items-center gap-1.5 text-[10.5px]">
              <span className="text-slate-700">Save this to <strong>{activeCase.title}</strong>?</span>
              <button
                type="button"
                disabled={state.status === "saving"}
                onClick={() => handleSave(key, s)}
                className="px-2 py-0.5 rounded-md bg-brand-950 text-white font-semibold disabled:opacity-60"
              >
                {state.status === "saving" ? "Saving..." : "Yes, save"}
              </button>
              <button
                type="button"
                disabled={state.status === "saving"}
                onClick={() => setSaveStates((m) => { const next = { ...m }; delete next[key]; return next; })}
                className="px-2 py-0.5 rounded-md border border-slate-300 text-slate-700"
              >
                Cancel
              </button>
            </div>
          ) : (
            <div className="space-y-1">
              {state?.status === "error" && <p className="text-[10px] text-red-700">{state.message}</p>}
              <button
                type="button"
                onClick={() => setSaveStates((m) => ({ ...m, [key]: { status: "confirm" } }))}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-brand-300 bg-white text-[10.5px] font-semibold text-brand-900 hover:bg-brand-50"
              >
                <BookmarkPlus className="w-3 h-3" /> Save to case
              </button>
            </div>
          )}
        </div>
      </div>
    );
  };

  return (
    <>
      {!isPage && (
      <button
        onClick={() => setIsOpen(!isOpen)}
        title="Open the Case Assistant"
        aria-label={isOpen ? "Close the Case Assistant" : "Open the Case Assistant"}
        className="fixed bottom-24 right-6 w-14 h-14 rounded-full flex items-center justify-center shadow-2xl transition-all duration-300 select-none cursor-pointer border bg-brand-950 border-brand-900 text-white hover:bg-slate-900 z-[100] no-print group hover:scale-105"
        id="parent-coaching-floating-btn"
      >
        <AnimatePresence mode="wait">
          {isOpen ? (
            <motion.div key="close-icon" initial={{ rotate: -90, opacity: 0 }} animate={{ rotate: 0, opacity: 1 }} exit={{ rotate: 90, opacity: 0 }} transition={{ duration: 0.15 }}>
              <X className="w-6 h-6 text-brand-200" />
            </motion.div>
          ) : (
            <motion.div key="chat-icon" className="relative" initial={{ scale: 0.8, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} exit={{ scale: 0.8, opacity: 0 }} transition={{ duration: 0.15 }}>
              <MessageSquare className="w-6 h-6 text-amber-300 group-hover:scale-110 transition-transform" />
              {material.documents.length > 0 && (
                <span className="absolute -top-2.5 -right-2.5 bg-emerald-500 text-white font-mono text-[9px] font-extrabold px-1.5 py-0.5 rounded-full border border-brand-950 shadow-sm">
                  {material.documents.length}
                </span>
              )}
            </motion.div>
          )}
        </AnimatePresence>
      </button>
      )}

      <AnimatePresence>
        {isOpen && (
          <motion.div
            initial={isPage ? false : { opacity: 0, y: 30, scale: 0.95 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 30, scale: 0.95 }}
            transition={{ duration: 0.25, ease: "easeOut" }}
            className={isPage
              ? "relative w-full h-[75vh] min-h-[520px] max-h-[820px] bg-white border border-slate-200 rounded-2xl shadow-sm flex flex-col overflow-hidden no-print"
              : "fixed bottom-44 right-4 left-4 sm:left-auto sm:right-6 sm:w-[380px] md:w-[430px] h-[70vh] max-h-[600px] bg-white border border-slate-200 rounded-2xl shadow-2xl flex flex-col overflow-hidden z-[99] no-print"}
            id={isPage ? "case-assistant-page" : "parent-coaching-sidebar"}
            role={isPage ? "region" : "dialog"}
            aria-label="Case Assistant"
          >
            <div className="bg-brand-950 text-white p-4 shrink-0 space-y-2.5 relative">
              <div className="flex justify-between items-center">
                <div className="flex items-center gap-2">
                  <div className="p-1.5 bg-brand-900 rounded-lg text-amber-300 border border-brand-800">
                    <Scale className="w-4 h-4" />
                  </div>
                  <div>
                    <h3 className="text-xs font-display font-extrabold tracking-wide uppercase text-slate-100">CYFSA Navigator Case Assistant</h3>
                    <p className="text-[10px] text-brand-300 font-medium">Ask anything. I use your documents and Ontario law when they help.</p>
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    onClick={handleClearChat}
                    title={clearConfirm ? "Tap again to clear this conversation" : "Clear this conversation"}
                    aria-label="Clear this conversation"
                    className={`p-1.5 rounded-md hover:bg-brand-900 transition-colors ${clearConfirm ? "text-amber-300" : "text-brand-300 hover:text-white"}`}
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                  {!isPage && (
                    <button onClick={() => setIsOpen(false)} aria-label="Close" className="p-1.5 rounded-md hover:bg-brand-900 text-brand-300 hover:text-white transition-colors">
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              </div>
              {clearConfirm && <p className="text-[10px] text-amber-200">Tap the bin again to clear this conversation. Your documents and case are not touched.</p>}

              {/* Which case the assistant reads and saves to */}
              <div className="bg-brand-900/60 border border-brand-900 rounded-lg p-2 text-[10.5px] space-y-1.5">
                {!uid ? (
                  <p className="text-brand-200">Using documents on this device. <span className="text-amber-200 font-semibold">Sign in</span> to use your saved case and save entries to it.</p>
                ) : casesState === "loading" && cases.length === 0 ? (
                  <p className="text-brand-200">Loading your cases...</p>
                ) : casesState === "error" ? (
                  <p className="text-brand-200">Your cases could not be loaded. <button type="button" onClick={() => void loadCases()} className="underline text-amber-200">Try again</button></p>
                ) : cases.length === 0 ? (
                  <p className="text-brand-200">No case yet. <Link href="/case-workspace" className="underline text-amber-200">Create one in the case workspace</Link> to save what you find.</p>
                ) : (
                  <label className="flex items-center gap-1.5">
                    <span className="font-semibold text-amber-200 shrink-0">Case:</span>
                    <select
                      value={caseId ?? ""}
                      onChange={(e) => chooseCase(e.target.value)}
                      aria-label="Case"
                      className="flex-1 min-w-0 bg-brand-900 border border-brand-800 text-[10.5px] font-semibold text-amber-100 rounded px-1.5 py-0.5 outline-none focus:border-amber-300"
                    >
                      {cases.map((c) => <option key={c.id} value={c.id}>{c.title}</option>)}
                    </select>
                  </label>
                )}
                <button
                  onClick={() => setShowFilesList(!showFilesList)}
                  className="flex items-center gap-1.5 font-semibold text-amber-200 hover:text-amber-100 outline-none transition-colors"
                >
                  <FolderOpen className="w-3.5 h-3.5 shrink-0" />
                  <span>
                    {material.documents.length} analysed document{material.documents.length !== 1 ? "s" : ""} on this device
                    {activeCase ? " + documents saved in your case" : ""}
                  </span>
                  {showFilesList ? <ChevronDown className="w-3 h-3" /> : <ChevronUp className="w-3 h-3" />}
                </button>
              </div>

              {showFilesList && (
                <div className="bg-brand-900 border border-brand-800/80 rounded-lg p-2 max-h-[110px] overflow-y-auto space-y-1 text-[10px] text-brand-100">
                  {material.documents.length === 0 && material.unreadable.length === 0 ? (
                    <p className="text-brand-300 italic text-center py-1">No documents on this device yet. Upload your paperwork in the Document Analyzer.</p>
                  ) : (
                    <>
                      {material.documents.map((d) => (
                        <div key={d.key} className="flex items-center gap-1.5 py-0.5 px-1 rounded">
                          <Check className="w-3 h-3 text-emerald-400 shrink-0" />
                          <span className="truncate font-mono font-medium">{d.name}</span>
                          <span className="text-[8px] text-brand-300 ml-auto bg-brand-950/80 px-1 rounded shrink-0">{d.analysed ? "analysed" : "text only"}</span>
                        </div>
                      ))}
                      {material.unreadable.map((name, i) => (
                        <div key={`u${i}`} className="flex items-center gap-1.5 py-0.5 px-1 rounded text-brand-300">
                          <AlertTriangle className="w-3 h-3 text-amber-400 shrink-0" />
                          <span className="truncate font-mono">{name}</span>
                          <span className="text-[8px] ml-auto shrink-0">text not readable yet</span>
                        </div>
                      ))}
                    </>
                  )}
                </div>
              )}
            </div>

            <div className="flex-1 overflow-y-auto p-4 space-y-4 bg-slate-50/50" aria-live="polite">
              {messages.map((msg) => {
                const { body, hasDisclaimer } = splitDisclaimer(msg.text);
                return (
                  <div key={msg.id} className={`flex flex-col ${msg.sender === "user" ? "items-end" : "items-start"}`}>
                    <div className={`max-w-[90%] rounded-2xl p-3 shadow-xs ${
                      msg.sender === "user"
                        ? "bg-brand-900 text-white rounded-tr-none"
                        : msg.error
                          ? "bg-red-50 border border-red-200 text-red-800 rounded-tl-none"
                          : "bg-white border border-slate-200 text-slate-800 rounded-tl-none"
                    }`}>
                      {msg.sender === "ai" ? (
                        <div className="space-y-2">
                          {msg.grounded === false && (hasDocuments || activeCase) && (
                            <p className="text-[9.5px] font-semibold text-slate-500 bg-slate-100 rounded px-1.5 py-0.5 inline-block">General answer: nothing in your documents matched this message</p>
                          )}
                          <div className="prose prose-sm">{parseMessageText(body, msg)}</div>

                          {msg.sources && msg.sources.length > 0 && (
                            <div className="border-t border-slate-100 pt-1.5">
                              <button
                                type="button"
                                onClick={() => setOpenSources((o) => ({ ...o, [msg.id]: !o[msg.id] }))}
                                className="flex items-center gap-1 text-[10px] font-semibold text-brand-800"
                              >
                                <FileText className="w-3 h-3" />
                                Where this comes from ({msg.sources.length})
                                {openSources[msg.id] ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
                              </button>
                              {openSources[msg.id] && (
                                <ul className="mt-1.5 space-y-1.5">
                                  {msg.sources.map((s) => (
                                    <li key={s.id} className="text-[10px] leading-snug bg-slate-50 border border-slate-200 rounded-lg p-1.5">
                                      <div className="font-semibold text-slate-800">
                                        <span className="font-mono text-brand-800 mr-1">{s.id}</span>
                                        {s.documentName || "Your document"}{s.page ? `, page ${s.page}` : ""}
                                        <span className="ml-1 font-normal text-slate-500">
                                          {s.type === "law" ? "· Ontario law" : s.type === "finding" ? (s.verified ? "· analysis finding, quote checked" : "· analysis finding") : "· document text"}
                                        </span>
                                        {s.type === "law" && typeof s.url === "string" && s.url.startsWith("https://") && (
                                          <a href={s.url} target="_blank" rel="noopener noreferrer" className="ml-1 font-normal text-brand-700 underline">official text</a>
                                        )}
                                      </div>
                                      <p className="text-slate-600 mt-0.5 whitespace-pre-line">{s.text.length > 320 ? `${s.text.slice(0, 320)}…` : s.text}</p>
                                    </li>
                                  ))}
                                </ul>
                              )}
                            </div>
                          )}

                          {msg.suggestions && msg.suggestions.length > 0 && (
                            <div className="border-t border-slate-100 pt-1.5 space-y-1.5">
                              <p className="text-[10px] font-semibold text-slate-600">You might want to keep these in your case:</p>
                              {msg.suggestions.map((s, i) => renderSuggestion(msg, s, i))}
                            </div>
                          )}

                          {hasDisclaimer && <p className="text-[9px] text-slate-400 leading-snug border-t border-slate-100 pt-1.5">{ASSISTANT_DISCLAIMER}</p>}
                        </div>
                      ) : (
                        <p className="text-[11.5px] leading-relaxed">{msg.text}</p>
                      )}
                    </div>
                    <span className="text-[8.5px] text-slate-400 mt-1 font-mono px-1">{msg.timestamp}</span>
                  </div>
                );
              })}

              {isQuerying && (
                <div className="flex flex-col items-start animate-pulse">
                  <div className="bg-white border border-slate-200 rounded-2xl rounded-tl-none p-3.5 flex items-center gap-2 max-w-[85%] shadow-xs">
                    <span className="w-2 h-2 bg-brand-600 rounded-full animate-bounce delay-100"></span>
                    <span className="w-2 h-2 bg-brand-600 rounded-full animate-bounce delay-200"></span>
                    <span className="w-2 h-2 bg-brand-600 rounded-full animate-bounce delay-300"></span>
                    <span className="text-[11px] font-mono text-slate-400 ml-1">Reading your documents...</span>
                  </div>
                </div>
              )}
              <div ref={messagesEndRef} />
            </div>

            <div className="px-3 py-2 bg-white border-t border-slate-100 shrink-0 space-y-1.5">
              <div className="flex items-center gap-1 text-[9px] text-brand-950 font-bold tracking-wider uppercase font-sans">
                <HelpCircle className="w-3.5 h-3.5 text-brand-700" />
                <span>{hasDocuments || activeCase ? "Ask about your documents, or anything else:" : "Common questions, or ask anything:"}</span>
              </div>
              <div className="flex gap-1.5 overflow-x-auto pb-1 no-scrollbar scroll-smooth">
                {chips.map((chip) => (
                  <button
                    key={chip.label}
                    disabled={isQuerying}
                    onClick={() => handleSendMessage(chip.query)}
                    className="shrink-0 px-2.5 py-1 text-[10px] font-semibold text-slate-700 bg-slate-100 hover:bg-brand-50 hover:text-brand-900 border border-slate-200 hover:border-brand-200 rounded-full cursor-pointer transition-all duration-200 whitespace-nowrap disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {chip.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="p-3 bg-slate-50 border-t border-slate-100 shrink-0">
              <form onSubmit={(e) => { e.preventDefault(); void handleSendMessage(); }} className="flex items-center gap-2">
                <input
                  type="text"
                  value={input}
                  maxLength={2000}
                  onChange={(e) => setInput(e.target.value)}
                  disabled={isQuerying}
                  aria-label="Your question"
                  placeholder="Ask me anything..."
                  className="flex-1 bg-white border border-slate-200/90 rounded-xl px-3 py-2 text-xs text-slate-800 placeholder-slate-400 outline-none focus:ring-1 focus:ring-brand-500 focus:border-brand-500 disabled:opacity-75"
                />
                <button
                  type="submit"
                  disabled={isQuerying || !input.trim()}
                  aria-label="Send"
                  className="p-2 bg-brand-950 hover:bg-slate-900 disabled:bg-slate-200 text-white disabled:text-slate-400 rounded-xl transition duration-200 flex items-center justify-center cursor-pointer shrink-0"
                >
                  <Send className="w-4 h-4" />
                </button>
              </form>
              <p className="mt-1.5 text-[8px] text-slate-400 font-medium font-sans leading-snug">
                <strong className="text-slate-500">Not legal advice.</strong> This assistant explains what your documents say and what the CYFSA generally provides. Check anything you rely on with a lawyer licensed by the Law Society of Ontario, or contact Legal Aid Ontario. Don't share details that could identify a child or family in a child protection case publicly.
              </p>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
}
