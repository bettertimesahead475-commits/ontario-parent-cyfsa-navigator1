/**
 * Parent-facing PDF (print-to-PDF HTML) built from the same parent view the on-screen report uses.
 * It is the default download. The full professional analysis is a separate brief (forensicPdfRenderer).
 */
import { buildParentReportView, type ParentFindingView, type ParentReportView } from "./parentReportView";
import { escapeHtml } from "./reportSectionsHtml";
import { STATUTE_ROOT_URL } from "./statuteReference";
import { reportSectionPrintStyle } from "./reportSectionTheme";
import { reportStampPrintStyles } from "./reportStamp";

export const PARENT_REPORT_DISCLAIMER =
  "This document is generated for informational/educational purposes only. It does not constitute legal advice or representation. Please consult a lawyer licensed by the Law Society of Ontario, or contact Legal Aid Ontario, before relying on any conclusion in this report.";

export interface ParentPdfOptions {
  /** Shown in the header. A redacted copy passes a neutral title. */
  documentTitle: string;
  /** Short label for the report type, e.g. "Quick Review" or "Forensic Deep Scan". */
  reportLabel: string;
  /** Redacted copies say so on the page. */
  redacted?: boolean;
  /**
   * "quick" gives the three most significant points in full and lists every other point by heading and location,
   * so nothing is dropped. "full" gives every point in full.
   */
  detail?: "quick" | "full";
}

/** Points shown in full in a Quick Review. The rest are still listed by heading and location. */
export const QUICK_FULL_POINTS = 3;

/** Finds CYFSA section numbers the report cites, so each can link to the official consolidation. */
export function citedCyfsaSections(view: ParentReportView, rawText: string[]): string[] {
  const found = new Set<string>();
  const pattern = /CYFSA(?:,[^]*?)?\s+s\.\s*(\d+(?:\.\d+)?(?:\(\d+\))?)/g;
  const sources = [
    ...view.findings.map((f: ParentFindingView) => f.whatTheLawSays),
    ...view.thresholdChecks,
    ...view.timelineChecks,
    ...rawText,
  ];
  for (const source of sources) {
    for (const m of source.matchAll(pattern)) found.add(m[1]);
  }
  return [...found].sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
}

const CSS = `
  @page { size: letter; margin: 18mm; }
  body { font-family: Arial, Helvetica, sans-serif; color: #0f172a; font-size: 10.5pt; line-height: 1.4; margin: 0; }
  h1 { font-size: 18pt; margin: 0 0 2mm; }
  h2 { font-size: 12pt; margin: 4mm 0 1.5mm; }
  ${reportSectionPrintStyle("h2")}
  h3 { font-size: 10.5pt; margin: 3mm 0 1mm; break-after: avoid; }
  p { margin: 1.5mm 0; }
  .meta { color: #475569; font-size: 9.5pt; margin-bottom: 4mm; }
  .notice { background: #fff7ed; border: 1px solid #fdba74; border-radius: 4px; padding: 2mm 3mm; font-size: 10pt; }
  .finding { border: 1px solid #cbd5e1; border-radius: 4px; padding: 1.5mm 3mm; margin: 2mm 0; break-inside: avoid; }
  .label { font-weight: bold; }
  .quote { background: #f8fafc; border-left: 3px solid #94a3b8; padding: 1mm 2mm; margin: 1mm 0; font-size: 10pt; }
  ul { margin: 1mm 0 1mm 5mm; padding: 0; }
  li { margin: 1mm 0; }
  .small { font-size: 9.5pt; color: #334155; }
  .footer { margin-top: 6mm; border-top: 1px solid #cbd5e1; padding-top: 2mm; font-size: 9pt; color: #475569; }
  a { color: #1d4ed8; }
`;

function esc(value: string): string {
  return escapeHtml(value);
}

function findingHtml(f: ParentFindingView): string {
  const parts: string[] = [];
  parts.push(`<h3>${esc(f.heading)}${f.evidenceLabel ? ` <span class="small">(${esc(f.evidenceLabel)})</span>` : ""}</h3>`);
  parts.push(`<p class="quote">${esc(f.whatHappened)}</p>`);
  if (f.whyItMatters) parts.push(`<p>${esc(f.whyItMatters)}</p>`);
  parts.push(`<p><span class="label">The law:</span> ${esc(f.whatTheLawSays)}</p>`);
  if (f.whatIsUnknown) parts.push(`<p><span class="label">Still unknown:</span> ${esc(f.whatIsUnknown)}</p>`);
  if (f.whatYouCanDo) parts.push(`<p><span class="label">What you can do:</span> ${esc(f.whatYouCanDo)}</p>`);
  parts.push(`<p class="small">Where: ${esc(f.evidenceDetail.location)}</p>`);
  return `<div class="finding">${parts.join("")}</div>`;
}

/** Splits "Question: ... | What the uploaded record shows: ..." into readable lines. */
function questionHtml(q: string): string {
  return `<li>${q.split(" | ").map((part, i) => (i === 0 ? `<span class="label">${esc(part)}</span>` : `<br>${esc(part)}`)).join("")}</li>`;
}

/**
 * Renders a complete, self-contained, print-ready parent report.
 * `rawCitationText` lets the caller pass extra analyzer text whose CYFSA citations should be linked.
 */
export function renderParentReportHtml(report: Record<string, any>, options: ParentPdfOptions, rawCitationText: string[] = []): string {
  const view = buildParentReportView(report);
  const sections = citedCyfsaSections(view, rawCitationText);
  const title = esc(options.documentTitle || "Uploaded document");
  const redactedNote = options.redacted ? `<p class="notice">This is a redacted copy. Names and free text were removed before this report was made.</p>` : "";

  const summaryHtml = view.summary
    .map((part) => `<h2>${esc(part.heading)}</h2><p>${esc(part.body)}</p>`)
    .join("");

  const quick = options.detail === "quick";
  const fullPoints = quick ? view.findings.slice(0, QUICK_FULL_POINTS) : view.findings;
  const listedPoints = quick ? view.findings.slice(QUICK_FULL_POINTS) : [];
  const findingsHtml = view.findings.length
    ? fullPoints.map(findingHtml).join("") +
      (listedPoints.length
        ? `<h3>Also raised (in brief)</h3><ul>${listedPoints
            .map((f) => `<li><span class="label">${esc(f.heading)}</span> &middot; ${esc(f.evidenceDetail.location)}</li>`)
            .join("")}</ul>`
        : "")
    : `<p>The analysis raised no points for this document.</p>`;

  const checks = [...view.thresholdChecks, ...view.timelineChecks];
  const checksHtml = checks.length
    ? `<h2>Legal checks</h2><p class="small">Each check says what to look for in the file. The result is not decided here.</p><ul>${checks.map((c) => `<li>${esc(c)}</li>`).join("")}</ul>`
    : "";

  const datesHtml = view.chronology.length
    ? `<h2>Key dates</h2><ul>${view.chronology.map((c) => `<li>${esc(c)}</li>`).join("")}</ul>`
    : "";

  const questionsHtml = view.questionsForCourt.length
    ? `<h2>Questions for your lawyer</h2><ul>${view.questionsForCourt.map(questionHtml).join("")}</ul>`
    : "";

  // Forensic Deep Scan only: a short list of every point before the detail, so the parent sees the whole picture first.
  const glanceHtml = !quick && view.findings.length
    ? `<h2>At a glance</h2><p class="small">Each point is listed once here, in priority order. The details follow.</p><ol>${view.findings
        .map((f) => `<li><span class="label">${esc(f.heading)}</span>, at ${esc(f.evidenceDetail.location)}.</li>`)
        .join("")}</ol>`
    : "";

  const linksHtml = sections.length
    ? `<h2>Check the law yourself</h2><p class="small">Each section below is in the Child, Youth and Family Services Act, 2017. Read the current text on e-Laws before relying on it. The links open the official consolidation.</p><ul>${sections
        .map((s) => `<li>CYFSA s. ${esc(s)}: <a href="${STATUTE_ROOT_URL}" target="_blank" rel="noopener noreferrer">${STATUTE_ROOT_URL}</a></li>`)
        .join("")}</ul>`
    : "";

  return `<!doctype html>
<html lang="en-CA">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${options.reportLabel} for ${title} - CYFSA Navigator</title>
<style>${CSS}${reportStampPrintStyles}</style>
</head>
<body>
<h1>${esc(options.reportLabel)}: your document explained</h1>
<p class="meta">Document: ${title} &middot; Made by CYFSA Navigator</p>
${redactedNote}
<p class="notice">This report gives legal information to help you prepare. It is not legal advice. Check each point with a lawyer before relying on it.</p>
${summaryHtml}
${glanceHtml}
<h2>Points raised in this document</h2>
${findingsHtml}
${checksHtml}
${datesHtml}
${questionsHtml}
${linksHtml}
<div class="footer">${esc(PARENT_REPORT_DISCLAIMER)}</div>
</body>
</html>`;
}
