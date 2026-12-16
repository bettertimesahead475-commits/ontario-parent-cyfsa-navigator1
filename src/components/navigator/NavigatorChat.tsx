/**
 * Navigator conversational assistant: streaming chat with stop, regenerate, edit, copy, read-aloud, dictation,
 * hands-free voice with interruption, clickable verified citations, editable memory and saved conversation history
 * (search, reopen, rename, delete; sidebar on wide screens, drawer on phones).
 * Shown at /legal-chat when VITE_NAVIGATOR_CHAT_ENABLED is "true". The server decides whether it can answer.
 */
import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { ArrowUp, Brain, Check, Copy, History, Mic, MicOff, Pencil, PhoneOff, RotateCcw, Square, Volume2, VolumeX, Waves } from "lucide-react";
import { apiFetch } from "../../utils/api";
import { streamNavigatorChat, type NavigatorEvent } from "../../utils/navigatorStream";
import { MessageBody, SourceList, type MessageSource } from "./NavigatorMessage";
import NavigatorMemoryPanel from "./NavigatorMemoryPanel";
import NavigatorHistory, { type HistorySession } from "./NavigatorHistory";
import { useVoice } from "./useVoice";
import { currentQueueOwner } from "../../utils/caseWorkspace/durableQueue";
import { LOCAL_WORKSPACE_EVENT, readLocalSelectedCase } from "../../utils/caseWorkspace/localWorkspace";
import { listShareableDocuments, SHARE_LIMITS, type ShareableDocument } from "./caseDocuments";

export const MAX_INPUT_CHARS = 8000;
export const LAST_SESSION_KEY = "navigator:last-session";

const remember = (id: string | null) => {
  try { if (id) localStorage.setItem(LAST_SESSION_KEY, id); else localStorage.removeItem(LAST_SESSION_KEY); } catch { /* storage blocked */ }
};
const lastSession = () => { try { return localStorage.getItem(LAST_SESSION_KEY); } catch { return null; } };

type Status = "streaming" | "done" | "stopped" | "error";
export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  status: Status;
  sources?: MessageSource[];
  verification?: Extract<NavigatorEvent, { type: "verification" }>["status"];
  route?: Extract<NavigatorEvent, { type: "meta" }>["route"];
  remembered?: string[];
  /** Saved notes waiting for the parent's confirmation, such as a proposed change to a court date. */
  awaiting?: string[];
  error?: string;
}

type OwnedCase = { id: string; title: string };
let seq = 0;
const newId = () => `m${Date.now().toString(36)}${(++seq).toString(36)}`;

const VERIFICATION_NOTE: Partial<Record<NonNullable<ChatMessage["verification"]>, string>> = {
  revised: "Checked: a reference that could not be verified was corrected.",
  references_removed: "The draft was withheld because a reference could not be verified.",
};

export default function NavigatorChat() {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [persistence, setPersistence] = useState<"server" | "ephemeral" | null>(null);
  const [cases, setCases] = useState<OwnedCase[]>([]);
  const [caseId, setCaseId] = useState<string>("");
  const [consentedCase, setConsentedCase] = useState<string | null>(null);
  const needsCaseConsent = Boolean(caseId && consentedCase !== caseId);
  const [shareable, setShareable] = useState<ShareableDocument[]>([]);
  const [shared, setShared] = useState<string[]>([]);
  const [editing, setEditing] = useState(false);
  const [openSource, setOpenSource] = useState<{ message: string; label: string } | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [showMemory, setShowMemory] = useState(false);
  const [memoryKey, setMemoryKey] = useState(0);
  const [online, setOnline] = useState(typeof navigator === "undefined" ? true : navigator.onLine);
  const [sessions, setSessions] = useState<HistorySession[] | null>(null);
  const [historyAvailable, setHistoryAvailable] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [historyQuery, setHistoryQuery] = useState("");
  const [historyOpen, setHistoryOpen] = useState(false);
  const [opening, setOpening] = useState(false);
  const queryRef = useRef("");
  queryRef.current = historyQuery;
  const abortRef = useRef<AbortController | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const stickToBottom = useRef(true);
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const liveRef = useRef(false);

  const send = useRef<(text: string, mode?: "new" | "regenerate" | "edit") => Promise<void>>(async () => undefined);

  const voice = useVoice({
    onUtterance: (text) => { void send.current(text, "new"); },
    onInterrupt: () => abortRef.current?.abort(),
  });
  liveRef.current = voice.live;

  useEffect(() => {
    const up = () => setOnline(true);
    const down = () => setOnline(false);
    window.addEventListener("online", up);
    window.addEventListener("offline", down);
    return () => { window.removeEventListener("online", up); window.removeEventListener("offline", down); };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const res = await apiFetch("/api/workspace/cases", { signal: controller.signal });
        const body = await res.json().catch(() => null);
        if (res.ok && Array.isArray(body?.items)) {
          const owned = (body.items as Array<Record<string, unknown>>).flatMap((r) => typeof r?.id === "string" ? [{ id: r.id, title: typeof r.title === "string" ? r.title : "Untitled case" }] : []);
          setCases(owned);
          // Start on the case the parent has open in the Analyzer, unless a conversation already chose one.
          const owner = currentQueueOwner();
          const selected = owner ? readLocalSelectedCase(owner) : null;
          if (selected && owned.some((c) => c.id === selected)) setCaseId((prev) => (prev || messagesRef.current.length ? prev : selected));
        }
      } catch { /* general questions still work */ }
    })();
    return () => controller.abort();
  }, []);

  useEffect(() => {
    let live = true;
    setShared([]);
    const load = () => { void listShareableDocuments(currentQueueOwner(), caseId).then((docs) => { if (live) setShareable(docs); }); };
    load();
    window.addEventListener(LOCAL_WORKSPACE_EVENT, load);
    return () => { live = false; window.removeEventListener(LOCAL_WORKSPACE_EVENT, load); };
  }, [caseId]);

  const sharedTotal = shareable.filter((d) => shared.includes(d.key)).reduce((n, d) => n + d.size, 0);
  const toggleShared = (doc: ShareableDocument) => setShared((prev) => prev.includes(doc.key) ? prev.filter((k) => k !== doc.key) : [...prev, doc.key]);

  const loadSessions = useCallback(async (q: string = queryRef.current) => {
    try {
      const res = await apiFetch(`/api/v2/navigator-history${q.trim() ? `?q=${encodeURIComponent(q.trim())}` : ""}`);
      if (res.status === 404 || res.status === 503 || res.status === 401) { setHistoryAvailable(false); return false; }
      const body = await res.json().catch(() => null);
      if (!res.ok || !Array.isArray(body?.sessions)) { setHistoryError("Your conversations could not be loaded."); return true; }
      setHistoryAvailable(true);
      setHistoryError(null);
      if (q === queryRef.current) setSessions(body.sessions as HistorySession[]);
      return true;
    } catch {
      setHistoryError("Your conversations could not be loaded.");
      return true;
    }
  }, []);

  const openSession = useCallback(async (id: string, options: { quiet?: boolean } = {}) => {
    if (abortRef.current) return;
    setOpening(true);
    try {
      const res = await apiFetch(`/api/v2/navigator-history?session=${encodeURIComponent(id)}`);
      const body = await res.json().catch(() => null);
      if (!res.ok || !Array.isArray(body?.messages)) {
        if (res.status === 404) remember(null);
        if (!options.quiet) setHistoryError(body?.message ?? "That conversation could not be opened.");
        return;
      }
      const restored: ChatMessage[] = (body.messages as Array<{ id: string; role: "user" | "assistant"; text: string; sources?: MessageSource[]; incomplete?: boolean }>)
        .map((m) => ({ id: m.id, role: m.role, text: m.text, status: "done", sources: m.sources?.length ? m.sources.map((x) => ({ ...x, used: true })) : undefined }));
      voice.stopSpeaking();
      setMessages(restored);
      setSessionId(body.session?.id ?? id);
      setPersistence("server");
      setCaseId(body.session?.caseId ?? "");
      setConsentedCase(null);
      setEditing(false);
      setInput("");
      setHistoryError(null);
      setHistoryOpen(false);
      stickToBottom.current = true;
      remember(body.session?.id ?? id);
    } catch {
      if (!options.quiet) setHistoryError("That conversation could not be opened.");
    } finally {
      setOpening(false);
    }
  }, [voice]);

  // On arrival: list saved conversations, then continue the last one used on this device.
  useEffect(() => {
    void (async () => {
      if (!(await loadSessions(""))) return;
      const last = lastSession();
      if (last && messagesRef.current.length === 0) await openSession(last, { quiet: true });
    })();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!historyAvailable) return;
    const t = setTimeout(() => { void loadSessions(historyQuery); }, 250);
    return () => clearTimeout(t);
  }, [historyQuery]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!historyOpen) return;
    const onKey = (e: globalThis.KeyboardEvent) => { if (e.key === "Escape") setHistoryOpen(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [historyOpen]);

  const renameSession = async (id: string, title: string) => {
    const res = await apiFetch("/api/v2/navigator-history", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ session_id: id, title }) }).catch(() => null);
    if (!res?.ok) { setHistoryError("That title was not saved."); return false; }
    setSessions((all) => all?.map((s) => (s.id === id ? { ...s, title } : s)) ?? all);
    return true;
  };

  const deleteSession = async (id: string) => {
    const res = await apiFetch(`/api/v2/navigator-history?session=${encodeURIComponent(id)}`, { method: "DELETE" }).catch(() => null);
    if (!res?.ok) { setHistoryError("That conversation was not deleted."); return false; }
    setSessions((all) => all?.filter((s) => s.id !== id) ?? all);
    if (id === sessionId) newConversation();
    return true;
  };

  useEffect(() => {
    const el = listRef.current;
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight;
  }, [messages]);

  const patch = useCallback((id: string, update: (m: ChatMessage) => ChatMessage) => {
    setMessages((all) => all.map((m) => (m.id === id ? update(m) : m)));
  }, []);

  send.current = async (raw: string, mode: "new" | "regenerate" | "edit" = "new") => {
    const text = raw.trim();
    if ((!text && mode !== "regenerate") || abortRef.current || needsCaseConsent) return;
    const prior = messagesRef.current;
    let base = prior;
    if (mode === "regenerate" || mode === "edit") {
      let lastUser = -1;
      for (let i = prior.length - 1; i >= 0; i--) if (prior[i].role === "user") { lastUser = i; break; }
      if (lastUser < 0) return;
      base = prior.slice(0, mode === "regenerate" ? lastUser + 1 : lastUser);
    }
    const userText = mode === "regenerate" ? base[base.length - 1].text : text;
    const history = (mode === "regenerate" ? base.slice(0, -1) : base)
      .filter((m) => m.status === "done" || m.role === "user")
      .slice(-40)
      .map((m) => ({ role: m.role, content: m.text }));
    const userMsg: ChatMessage = { id: newId(), role: "user", text: userText, status: "done" };
    const reply: ChatMessage = { id: newId(), role: "assistant", text: "", status: "streaming" };
    setMessages(mode === "regenerate" ? [...base, reply] : [...base, userMsg, reply]);
    setInput("");
    setEditing(false);
    setBusy(true);
    stickToBottom.current = true;
    const controller = new AbortController();
    abortRef.current = controller;
    voice.resetStream();
    if (liveRef.current) voice.markThinking();
    const useServerHistory = persistence === "server" && sessionId;
    const caseDocuments = caseId ? shareable.filter((d) => shared.includes(d.key))
      .map((d) => ({ name: d.name, text: d.text, ...(d.analysisNotes.length ? { analysisNotes: d.analysisNotes } : {}) })) : [];
    let domain: string | null = null;
    let checked = false;
    let finalText = "";
    try {
      const outcome = await streamNavigatorChat({
        message: userText,
        session_id: sessionId,
        case_id: caseId || null,
        ...(caseId ? { case_consent: true } : {}),
        regenerate: mode === "regenerate" && Boolean(useServerHistory),
        edit: mode === "edit" && Boolean(useServerHistory),
        voice: liveRef.current,
        ...(useServerHistory ? {} : { history }),
        ...(caseDocuments.length ? { case_documents: caseDocuments } : {}),
      }, {
        signal: controller.signal,
        onEvent: (e) => {
          switch (e.type) {
            case "meta":
              if (e.session_id) { setSessionId(e.session_id); remember(e.session_id); }
              setPersistence(e.persistence);
              domain = e.route.domain;
              patch(reply.id, (m) => ({ ...m, route: e.route }));
              break;
            case "delta":
              // Display only the final verification event on protected routes, even with a stale server.
              if (domain !== "general") break;
              finalText += e.text;
              patch(reply.id, (m) => ({ ...m, text: m.text + e.text }));
              if (liveRef.current) voice.speakStream(e.text);
              break;
            case "reset":
              finalText = "";
              patch(reply.id, (m) => ({ ...m, text: "" }));
              voice.stopSpeaking();
              break;
            case "verification":
              if (typeof e.text !== "string" || !e.text.trim()) break;
              checked = true;
              finalText = e.text;
              patch(reply.id, (m) => ({ ...m, verification: e.status, text: e.text }));
              break;
            case "sources":
              patch(reply.id, (m) => ({ ...m, sources: e.sources }));
              break;
            case "memory":
              patch(reply.id, (m) => ({
                ...m,
                remembered: e.saved.filter((s) => s.verification !== "needs_confirmation").map((s) => s.content),
                awaiting: e.saved.filter((s) => s.verification === "needs_confirmation").map((s) => s.content),
              }));
              setMemoryKey((k) => k + 1);
              break;
            case "done":
              patch(reply.id, (m) => domain !== "general" && !checked && !e.stopped
                ? { ...m, status: "error", error: "The answer wasn't checked. Please try again." }
                : { ...m, status: e.stopped ? "stopped" : "done" });
              if (e.saved) void loadSessions();
              if (liveRef.current) {
                if (domain === "general") voice.speakStream("", true);
                else if (checked && finalText && !e.stopped) voice.speak(finalText);
              }
              break;
            case "error":
              patch(reply.id, (m) => ({ ...m, status: "error", error: e.message }));
              break;
          }
        },
      });
      if (outcome.ok === false) patch(reply.id, (m) => ({ ...m, status: "error", error: outcome.message }));
      else patch(reply.id, (m) => (m.status === "streaming" ? { ...m, status: m.text ? "done" : "error", error: m.text ? undefined : "The answer was interrupted. Please try again." } : m));
    } catch {
      patch(reply.id, (m) => controller.signal.aborted
        ? { ...m, status: "stopped" }
        : { ...m, status: "error", error: navigator.onLine ? "The connection was interrupted. Please try again." : "You appear to be offline. Reconnect and try again." });
    } finally {
      abortRef.current = null;
      setBusy(false);
    }
  };

  const stop = () => { abortRef.current?.abort(); voice.stopSpeaking(); };

  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    void send.current(input, editing ? "edit" : "new");
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); submit(); }
    if (e.key === "Escape" && editing) { setEditing(false); setInput(""); }
  };

  const copy = async (m: ChatMessage) => {
    try { await navigator.clipboard.writeText(m.text); setCopied(m.id); setTimeout(() => setCopied(null), 1500); } catch { /* clipboard blocked */ }
  };

  const startEdit = () => {
    const lastUser = [...messages].reverse().find((m) => m.role === "user");
    if (!lastUser) return;
    setInput(lastUser.text);
    setEditing(true);
  };

  function newConversation() {
    stop();
    setConsentedCase(null);
    setCaseId("");
    setMessages([]);
    setSessionId(null);
    setPersistence(null);
    setEditing(false);
    setInput("");
    setHistoryOpen(false);
    remember(null);
  }

  const cite = (messageId: string, label: string) => {
    setOpenSource({ message: messageId, label });
    requestAnimationFrame(() => document.getElementById(`${messageId}-${label}`)?.scrollIntoView({ block: "nearest", behavior: "smooth" }));
  };

  const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant");
  const lastUserId = [...messages].reverse().find((m) => m.role === "user")?.id;

  const caseTitles = Object.fromEntries(cases.map((c) => [c.id, c.title]));
  const history = (onClose?: () => void) => <NavigatorHistory sessions={sessions} activeId={sessionId} query={historyQuery} onQuery={setHistoryQuery}
    onOpen={(id) => void openSession(id)} onNew={newConversation} onRename={renameSession} onDelete={deleteSession}
    caseTitles={caseTitles} error={historyError} disabled={busy || opening} onClose={onClose} />;

  return <div className="mx-auto flex h-[calc(100vh-4rem)] w-full max-w-6xl gap-3 px-2 py-3 sm:px-4">
    {historyAvailable && <aside className="hidden w-64 shrink-0 md:block" data-testid="history-sidebar">{history()}</aside>}
    {historyAvailable && historyOpen && <div className="fixed inset-0 z-40 md:hidden" role="dialog" aria-modal="true" aria-label="Conversations">
      <button type="button" aria-label="Close history" tabIndex={-1} className="absolute inset-0 h-full w-full bg-slate-900/40" onClick={() => setHistoryOpen(false)} />
      <div className="absolute inset-y-0 left-0 flex w-[85%] max-w-xs flex-col bg-white p-3 shadow-xl">{history(() => setHistoryOpen(false))}</div>
    </div>}
    <main className="flex min-w-0 flex-1 flex-col">
    <header className="flex flex-wrap items-center gap-2 pb-2">
      {historyAvailable && <button type="button" onClick={() => setHistoryOpen(true)} aria-label="Show conversations" aria-expanded={historyOpen} className="rounded border border-slate-300 bg-white p-1.5 hover:bg-slate-50 md:hidden"><History className="h-4 w-4" /></button>}
      <h1 className="mr-auto text-lg font-bold text-slate-900">Navigator Assistant</h1>
      <label className="text-sm">
        <span className="sr-only">Case to discuss</span>
        <select className="rounded border border-slate-300 bg-white px-2 py-1 text-sm" value={caseId} disabled={busy || messages.length > 0}
          onChange={(e) => { setCaseId(e.target.value); setConsentedCase(null); }} aria-label="Case to discuss">
          <option value="">No case selected</option>
          {cases.map((c) => <option key={c.id} value={c.id}>{c.title}</option>)}
          {caseId && !cases.some((c) => c.id === caseId) && <option value={caseId}>Saved case</option>}
        </select>
      </label>
      <button type="button" onClick={() => setShowMemory((v) => !v)} className="inline-flex items-center gap-1 rounded border border-slate-300 bg-white px-2 py-1 text-sm hover:bg-slate-50" aria-expanded={showMemory}>
        <Brain className="h-4 w-4" aria-hidden="true" /> Memory
      </button>
      <button type="button" onClick={newConversation} className={`rounded border border-slate-300 bg-white px-2 py-1 text-sm hover:bg-slate-50 ${historyAvailable ? "md:hidden" : ""}`}>New conversation</button>
    </header>
    {!online && <p role="alert" className="mb-2 rounded bg-amber-50 px-3 py-1 text-sm text-amber-800">You are offline. Messages will send when you reconnect.</p>}
    {caseId && <div className="mb-2 rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm">
      <label className="flex items-center gap-2 font-medium text-slate-800">
        <input type="checkbox" checked={!needsCaseConsent} disabled={busy}
          onChange={(e) => setConsentedCase(e.target.checked ? caseId : null)} aria-describedby="navigator-case-consent" />
        Share this case with Navigator
      </label>
      <p id="navigator-case-consent" className="mt-1 text-xs text-slate-600">
        This lets Navigator send relevant saved case documents and analysis, plus any files you tick below, to its AI provider to answer your questions. Leave it off and select No case for general questions.
      </p>
    </div>}
    {caseId && shareable.length > 0 && <fieldset className="mb-2 rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm">
      <legend className="px-1 text-xs font-semibold text-slate-700">Case documents the assistant can read</legend>
      <ul className="flex flex-wrap gap-x-4 gap-y-1">
        {shareable.map((d) => {
          const on = shared.includes(d.key);
          const full = !on && (shared.length >= SHARE_LIMITS.documents || sharedTotal + d.size > SHARE_LIMITS.totalChars);
          return <li key={d.key}><label className={`inline-flex items-center gap-1.5 ${full ? "text-slate-400" : ""}`}>
            <input type="checkbox" checked={on} disabled={busy || full} onChange={() => toggleShared(d)} />
            <span>{d.name}</span>{d.hasReport && <span className="text-xs text-green-700">(analysis saved)</span>}
          </label></li>;
        })}
      </ul>
      <p className="mt-1 text-xs text-slate-500">Ticked documents and their saved analysis go with your next messages. They are not analyzed again, so no credit is used.</p>
    </fieldset>}
    {showMemory && <div className="mb-2"><NavigatorMemoryPanel caseId={caseId || null} refreshKey={memoryKey} onClose={() => setShowMemory(false)} /></div>}

    <div ref={listRef} onScroll={(e) => { const el = e.currentTarget; stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80; }}
      className="flex-1 space-y-4 overflow-y-auto rounded-xl border border-slate-200 bg-slate-50 p-3" aria-live="polite" aria-busy={busy}>
      {opening && messages.length === 0 && <p className="py-10 text-center text-slate-500">Opening conversation…</p>}
      {messages.length === 0 && !opening && <div className="mx-auto max-w-lg py-10 text-center text-slate-600">
        <p className="text-base font-semibold text-slate-800">Ask anything.</p>
        <p className="mt-1 text-sm">Everyday questions, or questions about Ontario child protection and your own case. Legal answers cite verified sources.</p>
      </div>}
      {messages.map((m) => <div key={m.id} className={m.role === "user" ? "flex justify-end" : "flex justify-start"}>
        <div className={m.role === "user" ? "max-w-[85%] rounded-2xl rounded-br-sm bg-brand-700 px-4 py-2 text-white" : "max-w-[92%] rounded-2xl rounded-bl-sm border border-slate-200 bg-white px-4 py-3 text-slate-800 shadow-sm"}>
          {m.role === "user" ? <p className="whitespace-pre-wrap">{m.text}</p> : <>
            {m.text ? <MessageBody text={m.text} sources={m.sources} onCite={(label) => cite(m.id, label)} /> :
              m.status === "streaming" ? <p className="text-slate-500" aria-label="Navigator is thinking"><span className="animate-pulse">{m.route && m.route.domain !== "general" ? "Checking references…" : "Thinking…"}</span></p> : null}
            {m.status === "stopped" && <p className="mt-1 text-xs text-slate-500">Stopped.</p>}
            {m.error && <p role="alert" className="mt-1 text-sm text-red-700">{m.error}</p>}
            {m.verification && VERIFICATION_NOTE[m.verification] && <p className="mt-2 text-xs text-slate-500">{VERIFICATION_NOTE[m.verification]}</p>}
            {m.sources && <SourceList messageId={m.id} sources={m.sources} open={openSource?.message === m.id ? openSource.label : null} onToggle={(label) => setOpenSource(label ? { message: m.id, label } : null)} />}
            {m.remembered?.length ? <p className="mt-2 text-xs text-slate-500">Remembered: {m.remembered.join("; ")}. <button type="button" className="underline" onClick={() => setShowMemory(true)}>Review</button></p> : null}
            {m.awaiting?.length ? <p className="mt-2 text-xs text-amber-800">Needs your confirmation: {m.awaiting.join("; ")}. <button type="button" className="underline" onClick={() => setShowMemory(true)}>Review</button></p> : null}
            {m.status !== "streaming" && m.text && <div className="mt-2 flex gap-1 text-slate-500">
              <button type="button" onClick={() => copy(m)} aria-label="Copy answer" className="rounded p-1 hover:bg-slate-100">{copied === m.id ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}</button>
              {voice.supported.synthesis && <button type="button" onClick={() => voice.state === "speaking" ? voice.stopSpeaking() : voice.speak(m.text)} aria-label={voice.state === "speaking" ? "Stop reading" : "Read aloud"} className="rounded p-1 hover:bg-slate-100">{voice.state === "speaking" ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}</button>}
              {m.id === lastAssistant?.id && !busy && !needsCaseConsent && <button type="button" onClick={() => void send.current("", "regenerate")} aria-label="Regenerate answer" className="rounded p-1 hover:bg-slate-100"><RotateCcw className="h-4 w-4" /></button>}
            </div>}
          </>}
          {m.role === "user" && m.id === lastUserId && !busy && <button type="button" onClick={startEdit} aria-label="Edit message" className="mt-1 inline-flex items-center gap-1 text-xs text-white/80 hover:text-white"><Pencil className="h-3 w-3" /> Edit</button>}
        </div>
      </div>)}
    </div>

    {voice.live && <div className="mt-2 flex items-center justify-between rounded-xl border border-brand-200 bg-brand-50 px-3 py-2 text-sm" role="status">
      <span className="inline-flex items-center gap-2 font-medium text-brand-800"><Waves className="h-4 w-4" aria-hidden="true" />
        {voice.state === "speaking" ? "Navigator is speaking. Start talking to interrupt." : voice.state === "thinking" ? "Thinking…" : voice.interim ? `Hearing: ${voice.interim}` : "Listening…"}
      </span>
      <span className="flex gap-2">
        <button type="button" onClick={() => voice.setMuted(!voice.muted)} className="rounded border border-slate-300 bg-white px-2 py-1" aria-pressed={voice.muted}>{voice.muted ? "Unmute voice" : "Mute voice"}</button>
        <button type="button" onClick={() => { stop(); voice.endLive(); }} className="inline-flex items-center gap-1 rounded bg-red-600 px-2 py-1 text-white"><PhoneOff className="h-4 w-4" aria-hidden="true" /> End</button>
      </span>
    </div>}
    {voice.error && <p role="alert" className="mt-1 text-sm text-amber-800">{voice.error}</p>}

    <form onSubmit={submit} className="mt-2 rounded-xl border border-slate-300 bg-white p-2 shadow-sm focus-within:ring-2 focus-within:ring-brand-500">
      {editing && <p className="px-1 pb-1 text-xs text-slate-600">Editing your last message. Press Escape to cancel.</p>}
      <label htmlFor="navigator-input" className="sr-only">Message Navigator</label>
      <textarea id="navigator-input" rows={2} value={voice.dictating && voice.interim ? `${input}${input ? " " : ""}${voice.interim}` : input}
        onChange={(e) => setInput(e.target.value.slice(0, MAX_INPUT_CHARS))} onKeyDown={onKeyDown} maxLength={MAX_INPUT_CHARS}
        placeholder="Message Navigator…" className="block w-full resize-none border-0 p-1 focus:outline-none" />
      <div className="flex items-center gap-1">
        {voice.supported.recognition && <button type="button" disabled={voice.live}
          onClick={() => voice.dictating ? voice.stopDictation() : voice.startDictation((t) => setInput((v) => (v ? `${v} ${t}` : t).slice(0, MAX_INPUT_CHARS)))}
          aria-label={voice.dictating ? "Stop dictation" : "Dictate"} aria-pressed={voice.dictating} className="rounded p-2 text-slate-600 hover:bg-slate-100 disabled:opacity-40">
          {voice.dictating ? <MicOff className="h-5 w-5" /> : <Mic className="h-5 w-5" />}
        </button>}
        {voice.supported.recognition && voice.supported.synthesis && !voice.live && <button type="button" onClick={() => { voice.stopDictation(); voice.startLive(); }} className="inline-flex items-center gap-1 rounded px-2 py-2 text-sm text-slate-600 hover:bg-slate-100">
          <Waves className="h-4 w-4" aria-hidden="true" /> Voice conversation
        </button>}
        <span className="ml-auto text-xs text-slate-400">{input.length > MAX_INPUT_CHARS - 500 ? `${input.length}/${MAX_INPUT_CHARS}` : ""}</span>
        {busy
          ? <button type="button" onClick={stop} aria-label="Stop generating" className="rounded-full bg-slate-800 p-2 text-white hover:bg-slate-700"><Square className="h-4 w-4" /></button>
          : <button type="submit" disabled={!input.trim() || needsCaseConsent} aria-label="Send message" className="rounded-full bg-brand-700 p-2 text-white hover:bg-brand-800 disabled:opacity-40"><ArrowUp className="h-4 w-4" /></button>}
      </div>
    </form>
    <p className="mt-1 text-center text-[11px] text-slate-500">
      You are talking with an AI assistant. It gives legal information, not legal advice, and can make mistakes. {persistence === "ephemeral" ? "This conversation is not saved." : ""}
      {voice.supported.recognition ? " Voice input uses your browser's speech service." : ""}
    </p>
    </main>
  </div>;
}
