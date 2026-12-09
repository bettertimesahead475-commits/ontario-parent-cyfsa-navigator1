import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Mic, Send, Square } from "lucide-react";

export const MAX_LEGAL_CHAT_CHARS = 4000;

type SpeechResult = { isFinal: boolean; 0: { transcript: string } };
type SpeechResultEvent = { resultIndex: number; results: ArrayLike<SpeechResult> };
interface Recognition {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onstart: (() => void) | null;
  onresult: ((event: SpeechResultEvent) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

function recognitionType() {
  if (typeof window === "undefined") return undefined;
  const browser = window as Window & {
    SpeechRecognition?: new () => Recognition;
    webkitSpeechRecognition?: new () => Recognition;
  };
  return browser.SpeechRecognition ?? browser.webkitSpeechRecognition;
}

export function appendLegalDictation(draft: string, text: string) {
  const separator = draft && !/\s$/.test(draft) ? " " : "";
  return draft + separator + text;
}

function abortRecognition(ref: { current: Recognition | null }) {
  const recognition = ref.current;
  if (!recognition) return;
  ref.current = null;
  recognition.onstart = recognition.onresult = recognition.onerror = recognition.onend = null;
  try { recognition.abort(); } catch { /* The browser may have already closed this session. */ }
}

const BUTTON_FOCUS = "focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-2";

interface Props {
  id: string;
  value: string;
  onChange: (value: string) => void;
  onTranscript: (text: string) => void;
  busy: boolean;
  canSubmit: boolean;
  onCancel?: () => void;
  submitLabel?: string;
  placeholder?: string;
  keyboardSubmit?: boolean;
  children?: ReactNode;
}

export default function LegalChatComposer({
  id, value, onChange, onTranscript, busy, canSubmit, onCancel, submitLabel = "Ask",
  placeholder = "Ask about Ontario child protection…", keyboardSubmit = true, children,
}: Props) {
  const [dictation, setDictation] = useState<"idle" | "starting" | "listening" | "finishing">("idle");
  const [notice, setNotice] = useState<string | null>(null);
  const recognitionRef = useRef<Recognition | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const micRef = useRef<HTMLButtonElement>(null);
  const active = dictation === "starting" || dictation === "listening";
  const supported = Boolean(recognitionType());

  useEffect(() => {
    const stopWhenHidden = () => {
      if (!document.hidden || !recognitionRef.current) return;
      abortRecognition(recognitionRef);
      setDictation("idle");
      setNotice("Dictation stopped when you left this tab.");
    };
    document.addEventListener("visibilitychange", stopWhenHidden);
    return () => {
      document.removeEventListener("visibilitychange", stopWhenHidden);
      abortRecognition(recognitionRef);
    };
  }, []);

  useEffect(() => {
    if (!busy) return;
    abortRecognition(recognitionRef);
    setDictation("idle");
    setNotice(null);
  }, [busy]);

  const toggleDictation = () => {
    if (active) {
      setDictation("finishing");
      try { recognitionRef.current?.stop(); }
      catch {
        abortRecognition(recognitionRef);
        setDictation("idle");
      }
      return;
    }
    const SpeechRecognition = recognitionType();
    if (!SpeechRecognition || recognitionRef.current || busy) return;
    setNotice(null);
    try {
      const recognition = new SpeechRecognition();
      recognitionRef.current = recognition;
      recognition.continuous = true;
      recognition.interimResults = false;
      recognition.lang = "en-CA";
      const current = () => recognitionRef.current === recognition;

      recognition.onstart = () => {
        if (current()) setDictation(state => state === "starting" ? "listening" : state);
      };
      recognition.onresult = event => {
        if (!current()) return;
        const finalized: string[] = [];
        for (let i = event.resultIndex; i < event.results.length; i += 1) {
          const result = event.results[i];
          if (result.isFinal && result[0]?.transcript.trim()) finalized.push(result[0].transcript.trim());
        }
        if (finalized.length > 0) onTranscript(finalized.join(" "));
      };
      recognition.onerror = event => {
        if (!current()) return;
        setNotice(event.error === "not-allowed" || event.error === "service-not-allowed"
          ? "Microphone permission wasn’t granted. You can still type your question."
          : "Dictation couldn’t continue. You can try again or type your question.");
        abortRecognition(recognitionRef);
        setDictation("idle");
      };
      recognition.onend = () => {
        if (!current()) return;
        recognitionRef.current = null;
        setDictation("idle");
        if (document.activeElement === micRef.current) inputRef.current?.focus({ preventScroll: true });
      };

      setDictation("starting");
      recognition.start();
    } catch {
      abortRecognition(recognitionRef);
      setDictation("idle");
      setNotice("Dictation couldn’t start. Check microphone permissions or type your question.");
    }
  };

  const micLabel = active ? "Stop dictation" : "Start dictation";
  const micStatus = dictation === "starting" ? "Starting microphone…" : dictation === "listening" ? "Listening…"
    : dictation === "finishing" ? "Finishing dictation…" : null;

  const submitOnEnter = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!keyboardSubmit || e.key !== "Enter" || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey
      || e.nativeEvent.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    if (canSubmit && !busy && dictation === "idle") e.currentTarget.form?.requestSubmit();
  };

  return (
    <div className="rounded-3xl border border-slate-300 bg-white p-3 shadow-sm focus-within:border-brand-500 focus-within:ring-1 focus-within:ring-brand-500 sm:p-4">
      {children}
      <label htmlFor={id} className="sr-only">Your question</label>
      <textarea
        ref={inputRef} id={id} value={value} onChange={e => onChange(e.target.value)} onKeyDown={submitOnEnter}
        rows={2} disabled={busy} aria-describedby={`${id}-hint`}
        className="max-h-36 min-h-12 w-full resize-y border-0 bg-transparent px-2 py-1 text-base text-slate-900 placeholder:text-slate-500 focus:outline-none"
        placeholder={placeholder}
      />
      <div className="flex flex-wrap items-center justify-between gap-2 px-1">
        <div className="flex min-w-0 items-center gap-2">
          {supported ? (
            <button ref={micRef} type="button" onClick={toggleDictation} aria-label={micLabel} title={micLabel}
              aria-describedby={`${id}-mic-help`} disabled={busy || dictation === "finishing"}
              className={`inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-full ${BUTTON_FOCUS} ${active
                ? "bg-red-100 text-red-800 hover:bg-red-200" : "text-slate-700 hover:bg-slate-100 disabled:opacity-50"}`}>
              {active ? <Square className="h-4 w-4" aria-hidden="true" /> : <Mic className="h-5 w-5" aria-hidden="true" />}
            </button>
          ) : (
            <span id={`${id}-mic-help`} className="text-xs text-slate-500">Dictation unavailable in this browser.</span>
          )}
          <span className="text-xs font-medium text-slate-700" role={micStatus ? "status" : undefined}>{micStatus}</span>
        </div>
        {busy && onCancel ? (
          <button type="button" onClick={onCancel}
            className={`min-h-11 rounded-full border border-slate-300 px-4 text-sm font-medium hover:bg-slate-50 ${BUTTON_FOCUS}`}>
            Cancel
          </button>
        ) : (
          <button type="submit" disabled={!canSubmit || busy || dictation !== "idle"}
            className={`inline-flex min-h-11 items-center gap-2 rounded-full bg-brand-600 px-4 text-sm font-semibold text-white hover:bg-brand-700 disabled:opacity-50 ${BUTTON_FOCUS}`}>
            <Send className="h-4 w-4" aria-hidden="true" /> {submitLabel}
          </button>
        )}
      </div>
      {notice && <p className="mt-1 px-2 text-xs text-red-700" role="alert">{notice}</p>}
      {supported && (
        <p id={`${id}-mic-help`} className="mt-1 px-2 text-xs text-slate-600">
          Dictation uses your browser’s speech service, which may process audio. Review the text before sending.
        </p>
      )}
      <p className="mt-1 px-2 text-xs text-slate-600" id={`${id}-hint`}>
        {keyboardSubmit && <span className="hidden sm:inline">Enter to send · Shift+Enter for a new line · </span>}
        {Math.max(0, MAX_LEGAL_CHAT_CHARS - Array.from(value).length)} characters left
      </p>
    </div>
  );
}
