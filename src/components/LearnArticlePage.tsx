import React from "react";
import { Link } from "wouter";
import {
  CYFSA_CITATION, PUBLISHED_LEARN_ARTICLES, LEARN_INDEX_META, SOURCES_CHECKED, SOURCES_CHECKED_NOTE, sectionUrl,
  type Block, type LearnArticle,
} from "../data/learnArticles";

const INLINE = /(\*\*[^*]+\*\*|\{\{[^}]+\}\})/g;

export function Inline({ text }: { text: string }) {
  return (
    <>
      {text.split(INLINE).map((part, i) => {
        const link = /^\{\{([^|]+)\|([\d.]+)\}\}$/.exec(part);
        if (link) {
          return (
            <a key={i} href={sectionUrl(link[2])} target="_blank" rel="noopener noreferrer"
              className="text-brand-700 underline underline-offset-2 hover:text-brand-900"
              title={`CYFSA s. ${link[2]} on Ontario e-Laws (opens in a new tab)`}>{link[1]}</a>
          );
        }
        if (part.startsWith("**") && part.endsWith("**")) return <strong key={i}><Inline text={part.slice(2, -2)} /></strong>;
        return <React.Fragment key={i}>{part}</React.Fragment>;
      })}
    </>
  );
}

function BlockView({ block }: { block: Block }) {
  switch (block.type) {
    case "h2": return <h2 className="mt-8 text-xl font-bold text-slate-900">{block.text}</h2>;
    case "p": return <p className="mt-3 leading-relaxed text-slate-700"><Inline text={block.text} /></p>;
    case "note": return <p role="note" className="mt-4 rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm font-semibold text-amber-900"><Inline text={block.text} /></p>;
    case "ul": return <ul className="mt-3 list-disc space-y-2 pl-6 text-slate-700">{block.items.map((t, i) => <li key={i}><Inline text={t} /></li>)}</ul>;
    case "ol": return <ol className="mt-3 list-decimal space-y-2 pl-6 text-slate-700">{block.items.map((t, i) => <li key={i}><Inline text={t} /></li>)}</ol>;
    case "table": return (
      <div className="mt-4 overflow-x-auto" tabIndex={0} role="region" aria-label={block.head.join(", ")}>
        <table className="w-full border-collapse text-left text-sm text-slate-700">
          <thead><tr>{block.head.map((h) => <th key={h} scope="col" className="border-b-2 border-slate-200 px-3 py-2 font-bold text-slate-900">{h}</th>)}</tr></thead>
          <tbody>{block.rows.map((row, r) => <tr key={r} className="align-top">{row.map((c, i) => <td key={i} className="border-b border-slate-100 px-3 py-2"><Inline text={c} /></td>)}</tr>)}</tbody>
        </table>
      </div>
    );
  }
}

function Disclaimer() {
  return (
    <p className="mt-3 text-sm italic text-slate-600">
      Legal information, not legal advice. Every case turns on its own facts. Speak to a lawyer or call Legal Aid Ontario at 1-800-668-8258.
    </p>
  );
}

export function LearnArticleView({ article }: { article: LearnArticle }) {
  return (
    <article className="mx-auto max-w-3xl rounded-2xl border border-slate-200 bg-white p-6 sm:p-10">
      <nav aria-label="Breadcrumb" className="text-sm text-slate-600"><Link href="/learn" className="text-brand-700 underline">Articles</Link></nav>
      <h1 className="mt-2 text-3xl font-bold text-slate-900">{article.h1}</h1>
      <Disclaimer />
      <p className="mt-2 text-sm text-slate-600">{SOURCES_CHECKED_NOTE} Official-source check: {SOURCES_CHECKED}. Statute text: <a href={sectionUrl(article.sections[0])} target="_blank" rel="noopener noreferrer" className="text-brand-700 underline">Ontario e-Laws</a>.</p>
      {article.blocks.map((b, i) => <React.Fragment key={i}><BlockView block={b} /></React.Fragment>)}
      <h2 className="mt-8 text-xl font-bold text-slate-900">Limits of this article</h2>
      <ul className="mt-3 list-disc space-y-2 pl-6 text-slate-700">{article.limits.map((t, i) => <li key={i}>{t}</li>)}</ul>
      <h2 className="mt-8 text-xl font-bold text-slate-900">References</h2>
      <p className="mt-3 text-sm text-slate-600">Statute (legislation passed by the Ontario legislature). Practical steps in this article are suggestions, not legal requirements.</p>
      <ul className="mt-2 space-y-1 pl-6 text-sm text-slate-700 list-disc">
        {article.sections.map((s) => (
          <li key={s}><a href={sectionUrl(s)} target="_blank" rel="noopener noreferrer" className="text-brand-700 underline">{CYFSA_CITATION}, s. {s}</a></li>
        ))}
      </ul>
    </article>
  );
}

export function LearnIndexView() {
  return (
    <section className="mx-auto max-w-3xl rounded-2xl border border-slate-200 bg-white p-6 sm:p-10">
      <h1 className="text-3xl font-bold text-slate-900">{LEARN_INDEX_META.title}</h1>
      <Disclaimer />
      <p className="mt-2 text-sm text-slate-600">Each article links every legal point to the section of the Act on Ontario e-Laws. Official-source check: {SOURCES_CHECKED}.</p>
      {PUBLISHED_LEARN_ARTICLES.length === 0 && (
        <p className="mt-6 text-slate-700">These articles are being checked against the official text of the Act and are not published yet.</p>
      )}
      <ul className="mt-6 space-y-4">
        {PUBLISHED_LEARN_ARTICLES.map((a) => (
          <li key={a.slug}>
            <Link href={`/learn/${a.slug}`} className="text-lg font-semibold text-brand-700 underline">{a.h1}</Link>
            <p className="text-sm text-slate-600">{a.description}</p>
          </li>
        ))}
      </ul>
    </section>
  );
}
