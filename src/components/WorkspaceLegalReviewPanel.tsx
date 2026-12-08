import { Fragment, useEffect, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import { onAuthStateChanged } from "firebase/auth";
import { apiFetch } from "../utils/api";
import { auth } from "../utils/firebase";
import { listBrowserWorkspaceDocuments, LOCAL_WORKSPACE_EVENT, type LocalWorkspaceRecord } from "../utils/caseWorkspace/localWorkspace";
import { looksLikeRawFile } from "../utils/caseWorkspace/syncClient";
import LegalChatComposer, { appendLegalDictation } from "./LegalChatComposer";

const MAX_FILES = 6;
const MAX_DOCUMENT_CHARS = 90_000;
const MAX_QUESTION_CHARS = 4_000;
const MAX_HISTORY = 2;

interface ReviewDocument {
  key: string;
  name: string;
  text: string;
  analysisNotes?: string[];
}

interface ReviewPoint {
  label: string;
  text: string;
  document: string;
  location: string;
  quote: string;
}

interface ReviewResponse {
  answer: string;
  points: ReviewPoint[];
  legalSources: { section: string; url: string; kind?: string }[];
  nextStep: { action: string; why: string };
  ahead: { question: string; answer: string };
  disclaimer: string;
  analysisSources?: { id: string; document: string }[];
}

interface ReviewTurn {
  question: string;
  response: ReviewResponse;
}

const getOwner = () => auth.currentUser?.uid ?? null;
const subscribe = (listener: () => void) => onAuthStateChanged(auth, listener);

function briefNotes(row: LocalWorkspaceRecord): string[] {
  const report = row.reports?.deep || row.reports?.basic;
  if (!report) return [];
  const strings = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
  return [...new Set([report.fileSummary, ...strings(report.lawyerCaseBrief), ...strings(report.whatToVerify)]
    .filter((value): value is string => typeof value === "string" && Boolean(value.trim()))
    .map(value => value.trim().slice(0, 550)))].slice(0, 5);
}

function getSafeSourceUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.port || url.username || url.password) return null;
    const ontario = ["www.ontario.ca", "ontario.ca"].includes(url.hostname) &&
      /^\/laws\/(?:statute|regulation)\/[a-z0-9]+(?:\/v\d+)?\/?$/i.test(url.pathname);
    const federal = url.hostname === "laws-lois.justice.gc.ca" && /^\/eng\/Const\/(?:FullText|page-\d+)\.html$/i.test(url.pathname);
    const supremeCourt = url.hostname === "decisions.scc-csc.ca" &&
      /^\/scc-csc\/scc-csc\/en\/item\/\d+\/index\.do$/i.test(url.pathname);
    if (!ontario && !federal && !supremeCourt) return null;
    url.search = "";
    if (!/^#(?:BK\d+|sec\d+(?:subsec\d+)?|par\d+)$/i.test(url.hash)) url.hash = "";
    return url.href;
  } catch {
    return null;
  }
}

function readReviewResponse(value: unknown): ReviewResponse | null {
  if (!value || typeof value !== "object") return null;
  const response = value as Partial<ReviewResponse>;
  if (typeof response.answer !== "string" || !response.answer.trim() || typeof response.disclaimer !== "string") return null;
  if (!Array.isArray(response.points) || !response.points.every(p => p && ["label", "text", "document", "location", "quote"].every(
    field => typeof p[field as keyof ReviewPoint] === "string",
  ))) return null;
  if (!Array.isArray(response.legalSources) || !response.legalSources.every(s => s && typeof s.section === "string" && typeof s.url === "string")) return null;
  if (!response.nextStep || typeof response.nextStep.action !== "string" || !response.nextStep.action.trim() || typeof response.nextStep.why !== "string") return null;
  if (!response.ahead || typeof response.ahead.question !== "string" || typeof response.ahead.answer !== "string") return null;
  if (response.analysisSources !== undefined && (!Array.isArray(response.analysisSources) ||
    !response.analysisSources.every(source => source && typeof source.id === "string" && typeof source.document === "string"))) return null;
  return response as ReviewResponse;
}

function getRequestError(status: number): string {
  if (status === 401) return "Sign in again before asking for a document review.";
  if (status === 403) return "Document review is not available for this account.";
  if (status === 404) return "Document review is not available right now.";
  if (status === 413) return "The selected text or question is too long. Remove a document or shorten the question, then try again.";
  if (status === 422) return "I couldn’t verify an answer against the selected files. Start by checking whether the file or signed order your question is about is included.";
  if (status === 429) return "The daily review limit was reached. No new review was started.";
  return "The document review could not be completed. Please try again.";
}

function ReviewAnswer({ turn }: { turn: ReviewTurn }) {
  const { question, response } = turn;
  return (
    <article className="space-y-3 rounded-lg border border-slate-200 p-4 break-words">
      <p className="font-semibold whitespace-pre-wrap">Your question: {question}</p>
      <p className="whitespace-pre-wrap">{response.answer}</p>
      <div className="space-y-1 rounded-lg bg-brand-50 p-3">
        <h3 className="font-semibold">Start here</h3>
        <p>{response.nextStep.action}</p>
        <p className="text-slate-700">{response.nextStep.why}</p>
      </div>
      <div className="space-y-1">
        <h3 className="font-semibold">{response.ahead.question}</h3>
        <p>{response.ahead.answer}</p>
      </div>
      {response.points.length > 0 && (
        <div className="space-y-2">
          <h3 className="font-semibold">What to check in your documents</h3>
          <ul className="space-y-3">
            {response.points.map((point, index) => (
              <li key={index} className="rounded-lg bg-slate-50 p-3">
                <p className="font-semibold">{point.label}</p>
                <p className="whitespace-pre-wrap">{point.text}</p>
                <p className="mt-1 text-xs text-slate-600">{[point.document, point.location].filter(Boolean).join(" · ")}</p>
                {point.quote && <blockquote className="mt-2 border-l-2 border-slate-300 pl-3 whitespace-pre-wrap">{point.quote}</blockquote>}
              </li>
            ))}
          </ul>
        </div>
      )}
      {Boolean(response.analysisSources?.length) && (
        <div>
          <h3 className="font-semibold">Case brief notes discussed</h3>
          <ul className="list-disc pl-5">{response.analysisSources?.map(source =>
            <li key={source.id}>[{source.id}] {source.document} · saved Analyzer notes, not evidence</li>)}</ul>
        </div>
      )}
      {response.legalSources.length > 0 && (
        <div>
          <h3 className="font-semibold">Legal sources</h3>
          <ul className="list-disc pl-5">
            {response.legalSources.map((source, index) => {
              const href = getSafeSourceUrl(source.url);
              return <li key={index}>{href ? (
                <a href={href} target="_blank" rel="noopener noreferrer" className="underline">{source.section}</a>
              ) : source.section}{typeof source.kind === "string" ? <span className="text-slate-600"> ({source.kind})</span> : null}</li>;
            })}
          </ul>
        </div>
      )}
      <p className="text-xs text-slate-600">{response.disclaimer}</p>
    </article>
  );
}

function CaseReview({ owner, caseId }: { owner: string; caseId: string }) {
  const [documents, setDocuments] = useState<ReviewDocument[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [question, setQuestion] = useState("");
  const [consent, setConsent] = useState(false);
  const [turns, setTurns] = useState<ReviewTurn[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const requestRef = useRef<AbortController | null>(null);
  const turnsRef = useRef<HTMLDivElement>(null);
  const [composerEpoch, setComposerEpoch] = useState(0);

  useEffect(() => {
    if (turnsRef.current) turnsRef.current.scrollTop = turnsRef.current.scrollHeight;
  }, [turns]);

  useEffect(() => {
    let generation = 0;
    const refresh = () => {
      const id = ++generation;
      void listBrowserWorkspaceDocuments(owner, caseId).then(rows => {
        if (id !== generation || getOwner() !== owner) return;
        // The library also returns unassigned files for display. Sharing requires an exact owner and case match.
        setDocuments(rows.filter(row => row.owner === owner && row.caseId === caseId)
          .map(row => {
            const text = row.extractedText?.trim() && !looksLikeRawFile(row.extractedText) ? row.extractedText : "";
            const analysisNotes = briefNotes(row);
            return { key: row.key, name: row.filename, text, ...(analysisNotes.length ? { analysisNotes } : {}) };
          }));
        setLoadError(false);
        setLoading(false);
      }).catch(() => {
        if (id !== generation || getOwner() !== owner) return;
        setDocuments([]);
        setLoadError(true);
        setLoading(false);
      });
    };
    const onChange = (event: Event) => {
      if ((event as CustomEvent<{ owner?: string }>).detail?.owner === owner) refresh();
    };
    refresh();
    window.addEventListener(LOCAL_WORKSPACE_EVENT, onChange);
    window.addEventListener("focus", refresh);
    return () => {
      generation++;
      window.removeEventListener(LOCAL_WORKSPACE_EVENT, onChange);
      window.removeEventListener("focus", refresh);
      requestRef.current?.abort();
      requestRef.current = null;
    };
  }, [owner, caseId]);

  const available = documents.filter(doc => doc.text || doc.analysisNotes?.length);
  const displayOnly = documents.filter(doc => !doc.text && !doc.analysisNotes?.length);
  const chosen = selected.map(key => available.find(doc => doc.key === key)).filter((doc): doc is ReviewDocument => Boolean(doc));
  const characterCount = chosen.reduce((count, doc) => count + doc.text.length + (doc.analysisNotes ?? []).reduce((n, note) => n + note.length, 0), 0);
  const changedDocuments = chosen.length !== selected.length;
  const tooManyCharacters = characterCount > MAX_DOCUMENT_CHARS;
  const questionTooLong = question.length > MAX_QUESTION_CHARS;
  const canSend = !busy && !loading && (!loadError || selected.length === 0) && !changedDocuments
    && chosen.length <= MAX_FILES && !tooManyCharacters && Boolean(question.trim()) && !questionTooLong && consent;

  function toggleDocument(key: string) {
    setSelected(prev => prev.includes(key) ? prev.filter(id => id !== key) : prev.length < MAX_FILES ? [...prev, key] : prev);
    // Earlier answers may mention files the user no longer wants to share. Never carry them to a changed selection.
    setTurns([]);
    setComposerEpoch(epoch => epoch + 1);
    setConsent(false);
    setError("");
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSend || requestRef.current || getOwner() !== owner) return;
    const submittedQuestion = question.trim();
    const history = turns.slice(-MAX_HISTORY).map(turn => ({ question: turn.question, answer: turn.response.answer }));
    const controller = new AbortController();
    requestRef.current = controller;
    const isCurrent = () => getOwner() === owner && requestRef.current === controller && !controller.signal.aborted;
    setBusy(true);
    setConsent(false);
    setError("");
    try {
      const response = await apiFetch("/api/v2/legal-chat-document-review", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          question: submittedQuestion,
          documents: chosen.map(({ name, text, analysisNotes }) => ({ name, text, ...(analysisNotes ? { analysisNotes } : {}) })),
          ...(history.length > 0 ? { history } : {}),
        }),
      });
      if (!isCurrent()) return;
      if (!response.ok) { setError(getRequestError(response.status)); return; }
      const parsed = readReviewResponse(await response.json().catch(() => null));
      if (!isCurrent()) return;
      if (!parsed) { setError("The assistant returned an incomplete review. Please try again."); return; }
      setTurns(prev => [...prev, { question: submittedQuestion, response: parsed }].slice(-MAX_HISTORY));
      setQuestion("");
    } catch {
      if (isCurrent()) setError("The document review could not be completed. Please try again.");
    } finally {
      if (isCurrent()) {
        requestRef.current = null;
        setBusy(false);
      }
    }
  }

  return (
    <section aria-label="Legal Assistant document review" className="space-y-4 rounded-xl border border-slate-200 bg-white p-3 text-sm sm:p-5">
      <h2 className="text-base font-bold">Legal Assistant: ask about your case</h2>
      <p>Use this chat to ask about your case. The assistant can explain the records you select and say what they do not establish. This is legal information, not legal advice.</p>
      <p><a className="font-semibold underline" href="/legal-chat?scope=general">Ask a general question without sharing your case</a>. This opens a separate conversation and does not send the selections below.</p>
      <p className="text-xs text-slate-600">
        Original files stay in this browser. Navigator receives the names and extracted text of the files you choose.
        The AI provider receives selected text and any analysis notes shown in the case brief below, your question, and up to two previous turns for that selection. It does not attach the original file or send the filename as a separate field. The selected text can still contain personal details.
        The provider may keep that information under its own rules, separate from Navigator’s temporary Analyzer storage policy.
      </p>
      <p className="text-xs text-slate-600">
        Navigator does not save a cloud copy of this review conversation. This screen keeps the recent turns in this tab only.
        Leaving clears them. The assistant is not your lawyer. Do not assume what you send is privileged.
      </p>
      {loading && <p role="status">Finding this case’s files in your browser…</p>}
      {loadError && <p role="alert">This browser could not open your case files. You can still ask a general question or reload to try opening the files again.</p>}
      {!loading && !loadError && available.length === 0 && <p>No files in this case have readable text saved in this browser. You can still ask a general question. To review a file, run or retry text extraction in Document Analyzer. Nothing has been sent.</p>}
      <form onSubmit={submit} className="space-y-3">
          {available.length > 0 && <fieldset disabled={busy} className="space-y-2">
            <legend className="font-semibold">Choose up to six files from this case, or leave them unchecked</legend>
            {available.map(doc => (
              <label key={doc.key} className="flex gap-2 items-start">
                <input type="checkbox" checked={selected.includes(doc.key)}
                  disabled={!selected.includes(doc.key) && selected.length >= MAX_FILES}
                  onChange={() => toggleDocument(doc.key)} className="mt-1" />
                <span className="break-all">{doc.name} <span className="text-xs text-slate-600">({doc.text.length.toLocaleString()} document characters{doc.analysisNotes?.length ? " · Analysis notes available" : ""})</span></span>
              </label>
            ))}
          </fieldset>}
          {displayOnly.length > 0 && <details>
            <summary>Files not ready for chat ({displayOnly.length})</summary>
            <ul className="list-disc pl-5">{displayOnly.map(doc => <li key={doc.key}>{doc.name} (no readable text or saved analysis)</li>)}</ul>
          </details>}
          {chosen.some(doc => doc.analysisNotes?.length) && <section aria-label="Selected case brief" className="rounded-lg bg-slate-50 p-3">
            <h3 className="font-semibold">Case brief: analysis notes for the selected files</h3>
            <p className="text-xs text-slate-700">These are saved Analyzer summaries, not evidence or court findings. Check the originals for case facts.</p>
            {chosen.map(doc => doc.analysisNotes?.length ? <details key={doc.key} className="mt-2">
              <summary>{doc.name}</summary>
              <ul className="list-disc pl-5">{doc.analysisNotes.map((note, index) => <li key={index}>{note}</li>)}</ul>
            </details> : null)}
          </section>}
          <p aria-live="polite" className="text-xs text-slate-600">
            {chosen.length === 0 ? "No files selected. Only your question and recent turns from this selection will be sent." : `${chosen.length} of ${MAX_FILES} files, ${characterCount.toLocaleString()} of ${MAX_DOCUMENT_CHARS.toLocaleString()} characters.`}
          </p>
          {tooManyCharacters && <p role="alert">The selected files exceed 90,000 characters. Uncheck a file to continue. No text will be cut off.</p>}
          {changedDocuments && (
            <p role="alert">A selected file is no longer available. <button type="button" className="underline" onClick={() => {
              setSelected([]); setTurns([]); setConsent(false); setError("");
            }}>Clear selection</button> and choose again.</p>
          )}
          {turns.length > 0 && (
            <div ref={turnsRef} className="max-h-[55dvh] space-y-3 overflow-y-auto overscroll-contain rounded-xl px-1" role="region" tabIndex={0} aria-label="Review conversation">
              {turns.map((turn, index) => <Fragment key={index}><ReviewAnswer turn={turn} /></Fragment>)}
              <button type="button" disabled={busy} className="min-h-11 underline" onClick={() => {
                setTurns([]); setQuestion(""); setConsent(false); setError(""); setComposerEpoch(epoch => epoch + 1);
              }}>
                Clear this conversation
              </button>
            </div>
          )}
          {busy && <p role="status">Preparing an answer.</p>}
          {error && <p role="alert">{error}</p>}
          <div key={composerEpoch} className="sticky bottom-0 z-10 bg-white/95 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
            <LegalChatComposer id="case-legal-chat-query" value={question} onChange={value => {
              setQuestion(value);
              setConsent(false);
            }} onTranscript={text => {
              setQuestion(previous => appendLegalDictation(previous, text));
              setConsent(false);
            }} busy={busy} canSubmit={canSend} keyboardSubmit={false}
              submitLabel={busy ? "Preparing an answer…" : chosen.length > 0 ? "Review selected documents" : "Ask without sending files"}>
              {questionTooLong && <p role="alert" className="px-2 text-xs text-red-700">Your question is longer than 4,000 characters. Shorten it before sending.</p>}
              <label className="mb-2 flex min-h-11 items-start gap-2 rounded-lg bg-slate-50 p-2 text-xs text-slate-800">
                <input type="checkbox" checked={consent} onChange={e => setConsent(e.target.checked)} disabled={busy} className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{chosen.length > 0
                  ? "I agree to send the selected files’ extracted text, any case brief notes shown above, my question, and any previous turns shown here to the AI provider for this request."
                  : "I agree to send my question and any previous turns shown here to the AI provider for this request. No files will be sent."}</span>
              </label>
            </LegalChatComposer>
          </div>
      </form>
    </section>
  );
}

function SignedInCaseReview({ caseId }: { caseId: string }) {
  const owner = useSyncExternalStore(subscribe, getOwner, () => null);
  return owner ? <Fragment key={JSON.stringify([owner, caseId])}><CaseReview owner={owner} caseId={caseId} /></Fragment> : null;
}

export default function WorkspaceLegalReviewPanel({ caseId }: { caseId: string }) {
  if (import.meta.env.VITE_LEGAL_CHAT_CASE_REVIEW_ENABLED !== "true" || !caseId) return null;
  return <SignedInCaseReview caseId={caseId} />;
}
