/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Legal intelligence chat (POST /api/v2/legal-chat). Single conversation per visit: a new conversation starts a new
 * session. Answers are analytical perspectives on Ontario child protection law, not legal advice and not a judicial
 * decision. Each answer shows its verified citations, the authorities that could not be verified, and what is missing.
 */
import { useEffect, useRef, useState, type FormEvent } from "react";
import { AlertTriangle, Loader2, XCircle } from "lucide-react";
import { apiFetch } from "../utils/api";
import LegalChatHistory, { type HistorySession } from "./LegalChatHistory";
import LegalChatComposer, { appendLegalDictation, MAX_LEGAL_CHAT_CHARS } from "./LegalChatComposer";

// Mirrors OperatingMode and MODE_LABELS in shared/legal-intelligence/engine.ts. Kept local so the chat screen does not
// pull the server engine into the browser bundle. A test checks these values against the engine.
export const CHAT_MODES: Array<{ value: string; label: string }> = [
  { value: "mode_1_ask_legal_question", label: "Ask a legal question" },
  { value: "mode_2_society_counsel", label: "Society counsel perspective" },
  { value: "mode_3_parent_counsel", label: "Parent counsel perspective" },
  { value: "mode_4_neutral_judicial", label: "Neutral judicial assessment" },
  { value: "mode_5_compliance_review", label: "Society compliance review" },
  { value: "mode_6_comprehensive_assessment", label: "Comprehensive assessment" },
  { value: "mode_7_explain_documents", label: "Explain my documents" },
];

interface Citation {
  section_number: string;
  authority_name: string;
  title: string;
  source_url: string;
  verified?: boolean;
}

interface ChatAnalysis {
  active_mode_label?: string;
  applicable_law_date?: string;
  parent_friendly_view?: {
    what_this_means_for_you?: string;
    key_points?: string[];
    practical_next_steps?: string[];
  };
  citations?: Citation[];
  unverified_authorities?: string[];
  missing_information?: string[];
  disclaimer?: string;
  /** Present only for a verified reviewer of the case. Its shape varies by mode, so it is rendered generically. */
  professional_legal_view?: unknown;
}

type Narrative =
  | { status: "not_requested" }
  | { status: "model_unavailable" }
  | { status: "ok"; text: string; verified_citations: string[] }
  | { status: "withheld_unverified_citations"; unverified_citations: string[] };

interface ChatResponse {
  session_id: string;
  analysis: ChatAnalysis;
  narrative: Narrative;
  disclaimer: string;
}

const ERROR_MESSAGES: Record<string, string> = {
  NOT_FOUND: "This assistant is not available right now.",
  SIGN_IN_REQUIRED: "Please sign in to use the assistant.",
  INVALID_REQUEST: "Your question could not be sent. Check it and try again.",
  GENERAL_QUESTIONS_ONLY: "This version answers general questions only. Keep case documents in your workspace.",
  CASE_SOURCE_UNAVAILABLE: "Your case documents could not be loaded. Try again in a moment.",
  CHATBOT_STORE_NOT_CONFIGURED: "The assistant is not set up yet.",
  CHATBOT_STORE_UNAVAILABLE: "The assistant could not save this conversation. Try again in a moment.",
  ENGINE_ERROR: "The assistant could not answer this question. Try again.",
  PROFESSIONAL_MODE_REQUIRES_CASE: "Professional view needs a case to be selected.",
  PROFESSIONAL_MODE_REQUIRES_REVIEWER: "Professional view is available only to lawyers invited to review this case.",
  REVIEWER_CHECK_UNAVAILABLE: "The professional view could not be checked right now. Try again in a moment.",
};
const FALLBACK_ERROR = "Something went wrong. Please try again.";

type Phase =
  | { kind: "idle" }
  | { kind: "loading"; question: string }
  | { kind: "error"; message: string; question: string };

interface StoredMessage { id: string; role: string; mode: string | null; content: string; createdAt: string }

export default function LegalChatPanel() {
  const reviewedStarter = import.meta.env.VITE_LEGAL_CHAT_REVIEWED_STARTER === "true";
  const [mode, setMode] = useState<string>(CHAT_MODES[0].value);
  const [askAI, setAskAI] = useState(false);
  const [query, setQuery] = useState("");
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const controllerRef = useRef<AbortController | null>(null);
  const historyRequest = useRef<AbortController | null>(null);
  const transcriptRef = useRef<HTMLDivElement>(null);
  const [saved, setSaved] = useState<{ title: string | null; messages: StoredMessage[] } | null>(null);
  const [turns, setTurns] = useState<Array<{ response: ChatResponse; question: string }>>([]);
  const [composerEpoch, setComposerEpoch] = useState(0);
  const [caseId, setCaseId] = useState<string>("");
  const [professional, setProfessional] = useState(false);
  const [cases, setCases] = useState<Array<{ id: string; title: string }>>([]);
  const [sessions, setSessions] = useState<HistorySession[]>([]);
  const [historyError, setHistoryError] = useState<string | null>(null);

  const loadSessions = async () => {
    try {
      const res = await apiFetch("/api/v2/legal-chat-history");
      const body = await res.json().catch(() => null);
      if (res.ok && Array.isArray(body?.sessions)) {
        setSessions(body.sessions.map((s: any) => ({ id: String(s.id), title: s.title ?? null, updatedAt: String(s.updatedAt) })));
        setHistoryError(null);
      } else {
        setHistoryError(res.status === 503 ? "Saved conversations are not available right now." : "Your conversations could not be loaded.");
      }
    } catch {
      setHistoryError("Your conversations could not be loaded.");
    }
  };

  useEffect(() => {
    void loadSessions();
    if (reviewedStarter) return;
    void (async () => {
      try {
        const res = await apiFetch("/api/workspace/cases");
        const body = await res.json().catch(() => null);
        if (res.ok && Array.isArray(body?.items)) {
          setCases(body.items.map((c: any) => ({ id: String(c.id), title: String(c.title || "Untitled case") })));
        }
      } catch {
        /* Cases are optional: the assistant still answers general questions without one. */
      }
    })();
  }, []);

  useEffect(() => () => {
    controllerRef.current?.abort();
    historyRequest.current?.abort();
  }, []);

  useEffect(() => {
    if (transcriptRef.current) transcriptRef.current.scrollTop = transcriptRef.current.scrollHeight;
  }, [phase, saved, turns]);

  const clearConversation = () => {
    controllerRef.current?.abort();
    controllerRef.current = null;
    historyRequest.current?.abort();
    historyRequest.current = null;
    setQuery("");
    setComposerEpoch(epoch => epoch + 1);
    setSessionId(null);
    setSaved(null);
    setTurns([]);
    setPhase({ kind: "idle" });
  };

  const chooseCase = (value: string) => {
    clearConversation();
    setCaseId(value);
    setProfessional(false);
  };

  const openSession = async (id: string) => {
    if (id === sessionId) return;
    historyRequest.current?.abort();
    const controller = new AbortController();
    historyRequest.current = controller;
    try {
      const res = await apiFetch(`/api/v2/legal-chat-history?session=${encodeURIComponent(id)}`, { signal: controller.signal });
      const body = await res.json().catch(() => null);
      if (controller.signal.aborted) return;
      if (res.ok && body?.session && Array.isArray(body.messages)) {
        clearConversation();
        setCaseId(typeof body.session.caseId === "string" ? body.session.caseId : "");
        setProfessional(false);
        setSessionId(id);
        setSaved({ title: body.session.title ?? null, messages: body.messages });
        return;
      }
      setHistoryError("That conversation could not be opened.");
    } catch {
      if (!controller.signal.aborted) setHistoryError("That conversation could not be opened.");
    } finally {
      if (historyRequest.current === controller) historyRequest.current = null;
    }
  };

  const renameSession = async (id: string, title: string) => {
    const res = await apiFetch("/api/v2/legal-chat-history", {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ session_id: id, title }),
    });
    await loadSessions();
    if (!res.ok) setHistoryError("The conversation could not be renamed.");
  };

  const deleteSession = async (id: string) => {
    const res = await apiFetch(`/api/v2/legal-chat-history?session=${encodeURIComponent(id)}`, { method: "DELETE" });
    if (id === sessionId && res.ok) clearConversation();
    await loadSessions();
    if (!res.ok) setHistoryError("The conversation could not be deleted.");
  };

  const send = async (question: string, session: string | null, explain = false) => {
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    setPhase({ kind: "loading", question });
    try {
      const res = await apiFetch("/api/v2/legal-chat", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(explain ? { "X-Reviewed-AI": "1" } : {}) },
        body: JSON.stringify({
          query: question,
          ...(reviewedStarter ? {} : { mode }),
          ...(session ? { session_id: session } : {}),
          ...(!reviewedStarter && caseId ? { case_id: caseId } : {}),
          ...(!reviewedStarter && caseId && professional ? { audience: "professional" } : {}),
        }),
        signal: controller.signal,
      });
      const body = await res.json().catch(() => null);
      if (controllerRef.current !== controller || controller.signal.aborted) return;
      if (res.ok && body && typeof body.session_id === "string" && body.analysis) {
        setSessionId(body.session_id);
        setTurns(previous => [...previous, { response: body as ChatResponse, question }]);
        setPhase({ kind: "idle" });
        void loadSessions();
        return;
      }
      const code = typeof body?.error === "string" ? body.error : "";
      setPhase({ kind: "error", message: ERROR_MESSAGES[code] ?? FALLBACK_ERROR, question });
    } catch (error) {
      if (controllerRef.current !== controller || (error as { name?: string })?.name === "AbortError") return;
      setPhase({ kind: "error", message: FALLBACK_ERROR, question });
    } finally {
      if (controllerRef.current === controller) controllerRef.current = null;
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const question = query.trim();
    if (!question || Array.from(question).length > MAX_LEGAL_CHAT_CHARS || controllerRef.current) return;
    void send(question, sessionId, reviewedStarter && askAI);
    setAskAI(false);
    setQuery("");
  };

  const cancel = () => {
    const question = phase.kind === "loading" ? phase.question : "";
    controllerRef.current?.abort();
    controllerRef.current = null;
    setQuery(draft => draft || question);
    setPhase({ kind: "idle" });
  };

  const busy = phase.kind === "loading";
  const hasMessages = Boolean(saved || turns.length || phase.kind !== "idle");

  return (
    <section className="mx-auto flex min-h-[calc(100dvh-8rem)] w-full max-w-4xl flex-col px-3 py-4 font-sans text-slate-800 sm:px-6" aria-labelledby="legal-chat-title">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 id="legal-chat-title" className="text-2xl font-semibold text-slate-900">Legal assistant</h1>
        {hasMessages && (
          <button type="button" onClick={clearConversation}
            className="min-h-11 rounded-md border border-slate-300 px-4 py-2 text-sm font-medium hover:bg-slate-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500">
            New conversation
          </button>
        )}
      </header>

      <p className="mt-2 text-sm text-slate-600">
        This assistant explains Ontario child protection law. Its answers are analytical perspectives, not legal advice
        and not a court decision. Confirm anything important with a lawyer.
      </p>

      <div className="mt-4">
        <LegalChatHistory
          sessions={sessions}
          activeId={sessionId}
          error={historyError}
          onOpen={(id) => void openSession(id)}
          onRename={renameSession}
          onDelete={deleteSession}
        />
      </div>

      <div className="mt-4 space-y-3">
        {reviewedStarter && (
          <p className="rounded-md bg-slate-50 p-3 text-sm text-slate-700">
            This starter version answers general questions about selected Ontario child-protection procedures.
            Questions and answers are saved to your Navigator account. Do not paste case documents or personal details here.
          </p>
        )}
        {!reviewedStarter && <div className="grid gap-3 sm:grid-cols-2">
        <div>
          <label htmlFor="legal-chat-case" className="block text-sm font-medium text-slate-700">Case</label>
          <select id="legal-chat-case" value={caseId} onChange={(e) => chooseCase(e.target.value)}
            className="mt-1 min-h-11 w-full rounded-md border border-slate-300 bg-white px-3 py-2">
            <option value="">General question (no case)</option>
            {cases.map((c) => <option key={c.id} value={c.id}>{c.title}</option>)}
          </select>
          <p className="mt-1 text-xs text-slate-500">
            With a case selected, answers use that case's saved documents and analysis.
          </p>
          <label htmlFor="legal-chat-professional" className={`mt-3 flex min-h-11 items-start gap-3 text-sm ${caseId ? "text-slate-800" : "text-slate-400"}`}>
            <input id="legal-chat-professional" type="checkbox" checked={professional} disabled={!caseId}
              onChange={(e) => setProfessional(e.target.checked)}
              className="mt-1 h-4 w-4 rounded border-slate-300" />
            <span>
              Professional view (invited lawyers only)
              <span className="mt-0.5 block text-xs text-slate-500">
                Adds a legal analysis for the case. Available only to a lawyer you have invited to review this case.
              </span>
            </span>
          </label>
        </div>
        <div>
          <label htmlFor="legal-chat-mode" className="block text-sm font-medium text-slate-700">Answer type</label>
          <select id="legal-chat-mode" value={mode} onChange={(e) => setMode(e.target.value)}
            className="mt-1 min-h-11 w-full rounded-md border border-slate-300 bg-white px-3 py-2">
            {CHAT_MODES.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
          </select>
        </div>
        </div>}
      </div>

      <div ref={transcriptRef} className="mt-4 min-h-28 max-h-[57dvh] flex-1 space-y-4 overflow-y-auto overscroll-contain rounded-xl px-1 py-2 sm:px-2"
        role="region" tabIndex={0} aria-label="Conversation">
        {!hasMessages && (
          <div className="mx-auto max-w-md rounded-2xl bg-slate-50 p-5 text-center">
            <p className="text-lg font-semibold text-slate-900">What can I help you understand?</p>
            <p className="mt-1 text-sm text-slate-600">Ask about an Ontario child-protection process or court term.</p>
          </div>
        )}
        {saved && (
          <article className="space-y-4 rounded-xl border border-slate-200 bg-white p-4" aria-labelledby="legal-chat-transcript">
            <h2 id="legal-chat-transcript" className="text-base font-semibold text-slate-900">{saved.title || "Saved conversation"}</h2>
            <p className="text-xs text-slate-600">This is the saved transcript, including the source summaries from each answer.</p>
            {saved.messages.map(m => m.role === "user" ? <div key={m.id}><UserMessage question={m.content} /></div> : (
              <div key={m.id} className="min-w-0 whitespace-pre-line break-words text-slate-800">
                <p className="text-xs font-semibold uppercase tracking-wide text-slate-600">Assistant</p>
                <SavedAssistantMessage content={m.content} />
              </div>
            ))}
          </article>
        )}
        {turns.map((turn, index) => (
          <div key={index} className="space-y-3">
            <UserMessage question={turn.question} />
            <Answer response={turn.response} />
          </div>
        ))}
        {phase.kind !== "idle" && <UserMessage question={phase.question} />}
        {phase.kind === "loading" && (
          <p className="flex items-center gap-2 px-2 text-slate-700" role="status">
            <Loader2 className="h-5 w-5 animate-spin motion-reduce:animate-none" aria-hidden="true" /> Checking the legal sources and drafting an answer…
          </p>
        )}
        {phase.kind === "error" && (
          <div className="space-y-3 rounded-md border border-red-200 bg-red-50 p-4" role="alert">
            <p className="flex items-start gap-2 text-red-800">
              <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" /> <span>{phase.message}</span>
            </p>
            <button type="button" onClick={() => void send(phase.question, sessionId)}
              className="min-h-11 rounded-md border border-red-300 bg-white px-4 py-2 text-sm font-medium text-red-800 hover:bg-red-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-500">
              Try again
            </button>
          </div>
        )}
        <p className="sr-only" aria-live="polite">{phase.kind === "idle" && turns.length > 0 ? "Assistant answer added to the conversation." : ""}</p>
      </div>

      <form onSubmit={submit} aria-label="Ask a question"
        className="sticky bottom-0 z-10 mt-auto bg-white/95 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
        {reviewedStarter && import.meta.env.VITE_REVIEWED_AI === "true" && (
          <label className="flex items-start gap-2 py-2 text-sm text-slate-700">
            <input type="checkbox" checked={askAI} disabled={busy} onChange={e => setAskAI(e.target.checked)} />
            Send this question to the AI provider for a plain-language explanation when sources match. Leave out personal information.
          </label>
        )}
        <div key={composerEpoch}><LegalChatComposer id="legal-chat-query" value={query} onChange={setQuery}
          onTranscript={text => setQuery(previous => appendLegalDictation(previous, text))}
          busy={busy} canSubmit={Boolean(query.trim()) && Array.from(query).length <= MAX_LEGAL_CHAT_CHARS} onCancel={cancel}>
          {Array.from(query).length > MAX_LEGAL_CHAT_CHARS && <p role="alert" className="px-2 text-xs text-red-700">Shorten your question to 4,000 characters before sending.</p>}
        </LegalChatComposer></div>
      </form>
    </section>
  );
}

function UserMessage({ question }: { question: string }) {
  return (
    <div className="ml-auto max-w-[90%] rounded-2xl rounded-br-sm bg-slate-100 px-4 py-3 text-slate-900 sm:max-w-[80%]">
      <p className="text-xs font-semibold text-slate-600">You</p>
      <p className="mt-1 whitespace-pre-wrap break-words">{question}</p>
    </div>
  );
}

function SavedAssistantMessage({ content }: { content: string }) {
  try {
    const saved = JSON.parse(content) as Partial<ChatResponse>;
    const view = saved.analysis?.parent_friendly_view;
    if (view) {
      const points = Array.isArray(view.key_points) ? view.key_points.filter((text) => typeof text === "string") : [];
      const narrative = saved.narrative?.status === "ok" ? saved.narrative.text : null;
      const steps = Array.isArray(view.practical_next_steps) ? view.practical_next_steps.filter((text) => typeof text === "string") : [];
      const questions = Array.isArray(saved.analysis?.missing_information)
        ? saved.analysis.missing_information.filter((text) => typeof text === "string") : [];
      const citations = Array.isArray(saved.analysis?.citations) ? saved.analysis.citations.filter(c =>
        c?.verified === true && typeof c.authority_name === "string" && typeof c.title === "string" &&
        typeof c.section_number === "string" &&
        (c.source_url === "https://www.ontario.ca/laws/statute/17c14" || c.source_url === "https://www.ontario.ca/laws/regulation/990114")
      ) : [];
      return (
        <div className="mt-1 space-y-2">
          {typeof view.what_this_means_for_you === "string" && <p>{view.what_this_means_for_you}</p>}
          {typeof narrative === "string" && <p>AI explanation · {narrative}</p>}
          {points.length > 0 && <ul className="list-disc space-y-1 pl-5">{points.map((point, i) => <li key={i}>{point}</li>)}</ul>}
          <VerifiedLegalSources citations={citations} />
          {steps.length > 0 && <ul aria-label="Practical next steps" className="list-disc space-y-1 pl-5">{steps.map((step, i) => <li key={i}>{step}</li>)}</ul>}
          {questions.length > 0 && <ul aria-label="Information that would help" className="list-disc space-y-1 pl-5">{questions.map((question, i) => <li key={i}>{question}</li>)}</ul>}
          {typeof saved.disclaimer === "string" && <p className="text-xs text-slate-600">{saved.disclaimer}</p>}
        </div>
      );
    }
  } catch { /* History from older versions can be plain text. */ }
  return <p className="mt-1">{content}</p>;
}

function VerifiedLegalSources({ citations }: { citations: Citation[] }) {
  if (!citations.length) return null;
  return (
    <section aria-label="Verified legal sources">
      <h3 className="font-semibold text-slate-900">Verified legal sources</h3>
      <ul className="mt-2 space-y-2">
        {citations.map((c, i) => (
          <li key={i} className="text-sm text-slate-800">
            <span className="font-medium">{c.authority_name}, {c.section_number}</span> ({c.title})
            {c.source_url.startsWith("https://") && (
              <> — <a className="text-brand-700 underline" href={c.source_url} target="_blank" rel="noopener noreferrer">official text</a></>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

function Answer({ response }: { response: ChatResponse }) {
  const view = response.analysis.parent_friendly_view ?? {};
  const narrative = response.narrative;
  const unverified = response.analysis.unverified_authorities ?? [];
  const missing = response.analysis.missing_information ?? [];
  const citations = response.analysis.citations ?? [];

  return (
    <article className="space-y-5 rounded-md border border-slate-200 bg-white p-5" aria-label="Assistant answer">
      <div>
        <p className="text-xs uppercase tracking-wide text-slate-500">{response.analysis.active_mode_label}</p>
        <p className="mt-1 text-base font-semibold text-slate-900">Assistant</p>
      </div>

      {view.what_this_means_for_you && <p className="text-slate-800">{view.what_this_means_for_you}</p>}

      {narrative.status === "ok" && (
        <div className="whitespace-pre-line text-slate-800"><strong>AI explanation · Check against the sources below</strong><br />{narrative.text}</div>
      )}
      {narrative.status === "withheld_unverified_citations" && (
        <p className="rounded-md bg-amber-50 p-3 text-sm text-amber-900">
          A detailed answer was withheld because some of its citations could not be verified. The verified rules and
          steps below still apply.
        </p>
      )}
      {narrative.status === "model_unavailable" && (
        <p className="rounded-md bg-slate-50 p-3 text-sm text-slate-700">
          A detailed written answer is not available right now. The verified rules and steps below still apply.
        </p>
      )}

      {(view.key_points?.length ?? 0) > 0 && (
        <section aria-labelledby="legal-chat-points">
          <h3 id="legal-chat-points" className="font-semibold text-slate-900">Key points</h3>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-slate-800">
            {view.key_points!.map((p, i) => <li key={i}>{p}</li>)}
          </ul>
        </section>
      )}

      <VerifiedLegalSources citations={citations} />

      {unverified.length > 0 && (
        <section aria-labelledby="legal-chat-unverified" className="rounded-md bg-amber-50 p-3">
          <h3 id="legal-chat-unverified" className="font-semibold text-amber-900">Not verified, do not rely on these yet</h3>
          <ul className="mt-2 list-disc pl-5 text-sm text-amber-900">
            {unverified.map((u, i) => <li key={i}>{u}</li>)}
          </ul>
        </section>
      )}

      {missing.length > 0 && (
        <section aria-labelledby="legal-chat-missing">
          <h3 id="legal-chat-missing" className="font-semibold text-slate-900">Information that would help</h3>
          <ul className="mt-2 list-disc pl-5 text-slate-800">
            {missing.map((m, i) => <li key={i}>{m}</li>)}
          </ul>
        </section>
      )}

      <ProfessionalView value={response.analysis.professional_legal_view} />

      {(view.practical_next_steps?.length ?? 0) > 0 && (
        <section aria-labelledby="legal-chat-next">
          <h3 id="legal-chat-next" className="font-semibold text-slate-900">Practical next steps</h3>
          <ul className="mt-2 list-disc pl-5 text-slate-800">
            {view.practical_next_steps!.map((s, i) => <li key={i}>{s}</li>)}
          </ul>
        </section>
      )}

      <p className="flex items-start gap-2 border-t border-slate-200 pt-4 text-xs text-slate-600">
        <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-slate-400" aria-hidden="true" />
        <span>{response.disclaimer || response.analysis.disclaimer}</span>
      </p>
    </article>
  );
}

const MAX_VIEW_DEPTH = 5;

function humanizeKey(key: string): string {
  const spaced = key.replace(/_/g, " ").trim();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/** Renders the professional view without knowing its shape. Every value is rendered as text, so React escapes it. */
function ProfessionalView({ value }: { value: unknown }) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0) return null;
  return (
    <section aria-labelledby="legal-chat-professional-title" className="space-y-4 rounded-md border border-slate-300 p-4">
      <h3 id="legal-chat-professional-title" className="font-semibold text-slate-900">Professional view</h3>
      <p className="text-xs text-slate-600">
        Analysis for the invited lawyer. It is not a court finding, and nothing in it has been verified by a court.
      </p>
      {entries.map(([key, item]) => (
        <div key={key}>
          <h4 className="text-sm font-medium text-slate-900">{humanizeKey(key)}</h4>
          <ProfessionalValue value={item} depth={0} />
        </div>
      ))}
    </section>
  );
}

function ProfessionalValue({ value, depth }: { value: unknown; depth: number }) {
  if (depth > MAX_VIEW_DEPTH || value === null || value === undefined) return null;
  if (typeof value === "string") return <p className="mt-1 text-sm text-slate-800">{value}</p>;
  if (typeof value === "number" || typeof value === "boolean") return <p className="mt-1 text-sm text-slate-800">{String(value)}</p>;
  if (Array.isArray(value)) {
    return (
      <ul className="mt-1 list-disc space-y-1 pl-5 text-sm text-slate-800">
        {value.map((item, i) => <li key={i}><ProfessionalValue value={item} depth={depth + 1} /></li>)}
      </ul>
    );
  }
  if (typeof value === "object") {
    return (
      <dl className="mt-1 space-y-2 pl-2">
        {Object.entries(value as Record<string, unknown>).map(([key, item]) => (
          <div key={key}>
            <dt className="text-xs font-medium text-slate-600">{humanizeKey(key)}</dt>
            <dd><ProfessionalValue value={item} depth={depth + 1} /></dd>
          </div>
        ))}
      </dl>
    );
  }
  return null;
}
