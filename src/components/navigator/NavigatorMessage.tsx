/**
 * Renders one assistant answer: light markdown (paragraphs, lists, bold, headings) and clickable [Sn] citations
 * that open the matching verified source. Built from React elements only; no HTML from the model is injected.
 */
import { Fragment, useState, type ReactNode } from "react";
import type { SourceRef } from "../../../shared/navigator-ai/context";

export type MessageSource = SourceRef & { used: boolean };

function inline(text: string, onCite: (label: string) => void, sources: readonly MessageSource[], key: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /(\*\*[^*]+\*\*|\[S\d{1,2}\])/g;
  let last = 0;
  let i = 0;
  for (const m of text.matchAll(re)) {
    const idx = m.index ?? 0;
    if (idx > last) out.push(text.slice(last, idx));
    const token = m[0];
    if (token.startsWith("**")) out.push(<strong key={`${key}-b${i++}`}>{token.slice(2, -2)}</strong>);
    else {
      const label = token.slice(1, -1);
      const known = sources.some((s) => s.label === label);
      out.push(known
        ? <button key={`${key}-c${i++}`} type="button" onClick={() => onCite(label)} aria-label={`Show source ${label.slice(1)}`}
            className="mx-0.5 rounded bg-brand-50 px-1 align-super text-[0.7em] font-semibold text-brand-700 hover:bg-brand-100 focus:outline-none focus:ring-2 focus:ring-brand-500">{label}</button>
        : <Fragment key={`${key}-c${i++}`}>{token}</Fragment>);
    }
    last = idx + token.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export function MessageBody({ text, sources = [], onCite }: { text: string; sources?: readonly MessageSource[]; onCite: (label: string) => void }) {
  const blocks = text.split(/\n{2,}/);
  return <div className="space-y-2 leading-relaxed">
    {blocks.map((block, b) => {
      const lines = block.split("\n");
      if (lines.every((l) => /^[ \t]*(?:[-*•]|\d{1,3}\.)[ \t]+/.test(l))) {
        const ordered = /^[ \t]*\d{1,3}\./.test(lines[0]);
        const items = lines.map((l, j) => <li key={j}>{inline(l.replace(/^[ \t]*(?:[-*•]|\d{1,3}\.)[ \t]+/, ""), onCite, sources, `${b}-${j}`)}</li>);
        return ordered ? <ol key={b} className="ml-5 list-decimal space-y-1">{items}</ol> : <ul key={b} className="ml-5 list-disc space-y-1">{items}</ul>;
      }
      const heading = /^#{1,4}[ \t]+(\S.*)$/.exec(lines[0]);
      if (heading && lines.length === 1) return <p key={b} className="font-semibold text-slate-900">{inline(heading[1], onCite, sources, `${b}`)}</p>;
      return <p key={b} className="whitespace-pre-wrap">{lines.map((l, j) => <Fragment key={j}>{j > 0 && <br />}{inline(l.replace(/^#{1,4}[ \t]+/, ""), onCite, sources, `${b}-${j}`)}</Fragment>)}</p>;
    })}
  </div>;
}

export function SourceList({ messageId, sources, open, onToggle }: { messageId: string; sources: readonly MessageSource[]; open: string | null; onToggle: (label: string | null) => void }) {
  const [expanded, setExpanded] = useState(false);
  const used = sources.filter((s) => s.used);
  const shown = expanded ? sources : used.length ? used : [];
  if (!sources.length) return null;
  return <div className="mt-3 border-t border-slate-200 pt-2 text-sm">
    <div className="flex items-center justify-between">
      <span className="font-semibold text-slate-700">Verified sources</span>
      {sources.length > used.length && <button type="button" className="text-xs text-brand-700 underline" onClick={() => setExpanded((v) => !v)}>{expanded ? "Show cited only" : `Show all ${sources.length}`}</button>}
    </div>
    <ul className="mt-1 space-y-1">
      {shown.map((s) => <li key={s.label} id={`${messageId}-${s.label}`} className={`rounded p-1 ${open === s.label ? "bg-brand-50 ring-1 ring-brand-300" : ""}`}>
        <button type="button" className="text-left" onClick={() => onToggle(open === s.label ? null : s.label)}>
          <span className="font-semibold text-brand-700">[{s.label}]</span> {s.citation} — {s.title}
        </button>
        {open === s.label && <div className="mt-1 text-xs text-slate-600">
          {s.effectiveDate && <span>In force from {s.effectiveDate}. </span>}
          {/^https:\/\//.test(s.sourceUrl) && <a href={s.sourceUrl} target="_blank" rel="noreferrer noopener" className="underline">Read the official text</a>}
        </div>}
      </li>)}
    </ul>
  </div>;
}
