import React, { useState } from 'react';
import { apiFetch } from '../utils/api';
import { finishPrintWindow } from '../utils/printWindow';
import { describeRedactedFinalAssessment, renderFinalAssessmentHtml } from '../utils/finalAssessmentExport';
import { useRedaction } from '../utils/redaction';
import type { AssessmentReport } from '../../functions/api/final-case-assessment';
import { INPUT_TOO_LARGE_MESSAGE, SOURCE_SET_LIMIT_MESSAGE } from '../../shared/assessmentLimits';

const ERROR_MESSAGES: Record<string, string> = {
  INDIVIDUAL_CASE_ACCESS_REQUIRED: 'Your saved reports need active Individual Case Access',
  ACCESS_CHANGED: 'Your case access changed. Check your plan, then retry',
  MATTER_NOT_FOUND: 'This matter could not be found for your account',
  SOURCE_SET_TOO_LARGE: SOURCE_SET_LIMIT_MESSAGE,
  INPUT_TOO_LARGE: INPUT_TOO_LARGE_MESSAGE,
  ASSESSMENT_MOVED_TO_WORKSPACE: 'New assessments are made in your Case Workspace',
};
/** A customer-readable message for an API error body; unknown codes fall back to the server's wording. */
function errorMessage(body: { code?: string; error?: string } | null, fallback: string): string {
  return (body?.code && ERROR_MESSAGES[body.code]) || body?.error || fallback;
}
function savedAtLabel(createdAt: unknown): string {
  const date = typeof createdAt === 'string' && createdAt ? new Date(createdAt) : null;
  return date && !Number.isNaN(date.getTime()) ? date.toLocaleString() : 'Not recorded';
}

const labels = { overview: 'Case overview', chronology: 'Chronology', conflicts: 'Conflicting accounts', gaps: 'Evidence gaps', questions: 'Questions for counsel' };

/**
 * Earlier Final Case Assessments, read-only. New assessments are made in the Case Workspace, the only paid
 * generation path. Saved reports are still opened and exported here, so nothing a customer already has is lost.
 */
export default function FinalCaseAssessment({ redactionEnabled }: { redactionEnabled?: boolean } = {}) {
  const { enabled: storedRedaction } = useRedaction();
  const redact = redactionEnabled ?? storedRedaction;
  const [open, setOpen] = useState(false);
  const [matters, setMatters] = useState<{ id: string; title: string }[]>([]);
  const [matterId, setMatterId] = useState('');
  const [report, setReport] = useState<AssessmentReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  async function load(id?: string) {
    setBusy(true); setError(''); setNotice('');
    try {
      const res = await apiFetch('/api/final-case-assessment' + (id ? '?matterId=' + encodeURIComponent(id) : ''), { method: 'GET' });
      const body = await res.json();
      if (!res.ok) throw new Error(errorMessage(body, 'Assessment unavailable'));
      if (body.matters) { setMatters(body.matters); setMatterId(''); setReport(null); }
      else {
        setReport(body.report ?? null);
        if (!body.report) setNotice('No earlier assessment is saved for this matter.');
      }
    } catch (e) { setError(e instanceof Error ? e.message : 'Assessment unavailable'); }
    finally { setBusy(false); }
  }
  function downloadPdf() {
    if (!report) return;
    let html: string;
    try { html = renderFinalAssessmentHtml(report, { redact }); }
    catch { setError(redact ? 'The redacted copy could not be prepared, so nothing was exported' : 'The PDF could not be prepared'); return; }
    const printWindow = window.open('', '_blank');
    if (!printWindow) { setError('Allow pop-ups for this site to save the assessment as a PDF'); return; }
    printWindow.document.write(html);
    printWindow.document.close();
    finishPrintWindow(printWindow);
  }
  return <section className="rounded-xl border border-indigo-200 bg-white p-4 space-y-3" aria-label="Final Case Assessment">
    <button type="button" className="font-bold text-indigo-900" aria-expanded={open} onClick={() => { setOpen(!open); if (!open) void load(); }}>Final Case Assessment</button>
    {open && <>
      <p className="text-sm">Saved reports from earlier assessments are kept here and can be opened and downloaded. Reading them uses no credit.</p>
      <p className="text-sm">New assessments are made in your <a className="underline" href="/case-workspace">Case Workspace</a>, from the documents in that case.</p>
      <p className="text-sm">Educational preparation for counsel. Findings remain preliminary and require source review.</p>
      <label className="block">Your matter <select aria-label="Assessment matter" disabled={busy} value={matterId} onChange={e => { const id = e.target.value; setMatterId(id); setReport(null); if (id) void load(id); }} className="border rounded p-2 ml-2">
        <option value="">Choose a saved matter</option>{matters.map(m => <option key={m.id} value={m.id}>{m.title}</option>)}
      </select></label>
      {!busy && !matters.length && !error && <p>No earlier assessments are saved.</p>}
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert">{error.replace(/\.$/, '')}.</p>}
      {report && <article className="space-y-4"><h2 className="font-bold text-xl">Final Case Assessment — {report.title}</h2><p className="text-sm">Saved {savedAtLabel(report.createdAt)}</p>
        <button type="button" onClick={downloadPdf} className="border rounded px-4 py-2">{redact ? 'Download redacted PDF' : 'Download PDF'}</button>
        {redact && (() => { const preview = describeRedactedFinalAssessment(report); return <div className="text-sm border rounded p-3" aria-label="Redacted PDF contents"><p className="font-bold">The redacted PDF includes:</p><ul className="list-disc pl-5">{preview.included.map(t => <li key={t}>{t}</li>)}</ul><p className="font-bold mt-2">It withholds:</p><ul className="list-disc pl-5">{preview.withheld.map(t => <li key={t}>{t}</li>)}</ul><p className="mt-2">Names can't be reliably detected in free text, so wording is withheld rather than partly masked. Turn redaction off to export the full report.</p></div>; })()}
        {Object.entries(labels).map(([key, label]) => <section key={key}><h3 className="font-bold">{label}</h3><ul className="list-disc pl-5">{report.sections[key as keyof typeof labels].map((p, i) => <li key={i}>{p.text} <span className="text-sm">{p.sources.map(id => { const source = report.sources.find(s => s.id === id); return <a className="underline mr-2" key={id} href={'#assessment-source-' + id}>{source ? `${source.document}, p. ${source.page}` : `Source ${id} (not in the saved source list)`}</a>; })}</span></li>)}</ul></section>)}
        <section><h3 className="font-bold">Source pages reviewed</h3>{report.sources.map(s => <details key={s.id} id={'assessment-source-' + s.id}><summary>{s.document}, page {s.page}</summary><p className="whitespace-pre-wrap">{s.text}</p></details>)}</section>
      </article>}
    </>}
  </section>;
}
