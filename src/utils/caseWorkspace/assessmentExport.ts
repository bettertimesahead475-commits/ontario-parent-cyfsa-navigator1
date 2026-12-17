import { reportStampPrintStyles } from "../reportStamp";
/**
 * Labels and the downloadable HTML for a case assessment. Pure: no network, no DOM.
 * The HTML is a standalone page; the parent can print it to PDF from their browser.
 */
import type { CategoryKey, Citation, EntryReview, ParentView, PointDifference, ProfessionalEntry, SourceEntry } from "./caseAssessment";

export interface CaseAssessmentView {
  reused?: boolean;
  createdAt: string;
  parent: ParentView;
  professional: { category: CategoryKey; entries: ProfessionalEntry[] }[];
  sourceCount: number;
  documentsWithoutText: string[];
  unpaginated: string[];
  /** Every cited source with its full text, so a citation can be opened. Absent on reports saved before it existed. */
  sources?: Record<string, SourceEntry>;
  /** Counts from the Citation Firewall, when it reviewed the report. */
  firewall?: { verified: number; relocated: number; partlySupported: number; unverified: number; missingAttachments: number };
}

export const CASE_ASSESSMENT_LABELS: Record<CategoryKey, string> = {
  rights_concerns: "Rights concerns",
  procedural_concerns: "Procedural concerns",
  contradictions: "Contradictions between documents",
  later_changes: "Later changes in circumstances (not contradictions)",
  other_differences: "Other differences between documents (not contradictions)",
  date_conflicts: "Conflicting dates",
  changed_allegations: "Changed allegations",
  unsupported_claims: "Claims without stated support",
  court_orders: "Court orders",
  outstanding_requirements: "Outstanding requirements",
  missing_evidence: "Missing evidence",
  supporting_evidence: "Supporting evidence",
  evidence_to_address: "Evidence to address",
  allegations: "Allegations",
  disputed_statements: "Disputed statements",
  verified_facts: "Facts stated in the documents",
  judicial_findings: "Judicial findings",
  legal_concerns: "Possible legal concerns to check",
  counsel_questions: "Questions for counsel",
  next_steps: "Next steps",
  unverified_points: "Unverified points (held back: citation could not be checked)",
};

export const ASSESSMENT_DISCLAIMER =
  "Educational preparation for counsel. Findings remain preliminary and require source review.";

/** Plain-language section names for the parent view. The professional brief keeps CASE_ASSESSMENT_LABELS. */
export const PARENT_CASE_ASSESSMENT_LABELS: Record<CategoryKey, string> = {
  rights_concerns: "Possible rights concerns",
  procedural_concerns: "Possible problems with the process",
  contradictions: "Places where documents disagree",
  later_changes: "Things that changed later (not a contradiction)",
  other_differences: "Other differences that are not contradictions",
  date_conflicts: "Dates that do not match",
  changed_allegations: "Claims that changed over time",
  unsupported_claims: "Claims with no stated proof",
  court_orders: "Court orders",
  outstanding_requirements: "What is still needed",
  missing_evidence: "Records that are missing",
  supporting_evidence: "Evidence that supports the claims",
  evidence_to_address: "Evidence you may need to respond to",
  allegations: "Claims made against you",
  disputed_statements: "Statements that are disputed",
  verified_facts: "Facts the documents state",
  judicial_findings: "What a judge has decided",
  legal_concerns: "Possible legal issues to check",
  counsel_questions: "Questions for your lawyer",
  next_steps: "Next steps",
  unverified_points: "Points we could not check (not shown as findings)",
};

export const PARENT_ASSESSMENT_TITLE = "Your case summary";

/** Parent-facing disclaimer. Same meaning as ASSESSMENT_DISCLAIMER, in everyday words. */
export const PARENT_ASSESSMENT_DISCLAIMER =
  "This is general information to help you prepare. It is not legal advice. The points are preliminary, so check each one with your lawyer.";

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));

function header(view: CaseAssessmentView, title: string): string {
  const notes: string[] = [];
  if (view.documentsWithoutText.length) notes.push(`Not included (no readable text): ${view.documentsWithoutText.join(", ")}.`);
  if (view.unpaginated.length) notes.push(`Page numbers unavailable for: ${view.unpaginated.join(", ")}. Shown as page 1.`);
  return `<h1>${escapeHtml(title)}</h1>
<p>Saved ${escapeHtml(view.createdAt)}. Sources reviewed: ${view.sourceCount}.</p>
${notes.map(n => `<p>${escapeHtml(n)}</p>`).join("\n")}`;
}

/** Plain words for an allegation's review lists, in the order they are shown. */
export const REVIEW_LIST_LABELS: { key: keyof EntryReview; label: string }[] = [
  { key: "supports", label: "Supported by" },
  { key: "disputes", label: "Conflicts with" },
  { key: "laterChanges", label: "Changed later" },
];

const refs = (list: Citation[]) => list.map(c => escapeHtml(c.reference)).join("; ");

/** The check label, difference type and review lists for one entry, as HTML. Empty for older reports. */
function extrasHtml(e: { check?: { label: string; note?: string }; review?: EntryReview; difference?: PointDifference }): string {
  const parts: string[] = [];
  if (e.difference) parts.push(`<p class="diff"><strong>${escapeHtml(e.difference.label)}:</strong> ${escapeHtml(e.difference.explanation)}</p>`);
  if (e.review) {
    for (const { key, label } of REVIEW_LIST_LABELS) {
      parts.push(`<p class="rev">${escapeHtml(label)}: ${e.review[key].length ? refs(e.review[key]) : "none found in these documents"}</p>`);
    }
  }
  if (e.check) parts.push(`<p class="check">${escapeHtml(e.check.label)}${e.check.note ? `. ${escapeHtml(e.check.note)}` : ""}</p>`);
  return parts.join("");
}

function parentHtml(view: CaseAssessmentView): string {
  const body = view.parent.sections.map(section => `<section>
<h2>${escapeHtml(PARENT_CASE_ASSESSMENT_LABELS[section.category])}</h2>
<ul>${section.entries.map(e => `<li>${escapeHtml(e.text)} <em>${escapeHtml(e.basis)}</em> <span>${e.references.map(escapeHtml).join("; ")}</span>${extrasHtml(e)}</li>`).join("")}</ul>
</section>`).join("\n");
  return header(view, PARENT_ASSESSMENT_TITLE) + "\n" + body;
}

function professionalHtml(view: CaseAssessmentView): string {
  const body = view.professional.map(section => `<section>
<h2>${escapeHtml(CASE_ASSESSMENT_LABELS[section.category])}</h2>
${section.entries.map(e => `<div class="point">
<p>${escapeHtml(e.text)} <em>${escapeHtml(e.basis)}</em></p>
${e.quote ? `<blockquote>${escapeHtml(e.quote)}</blockquote>` : ""}
${extrasHtml(e)}
<ul>${e.sources.map(s => `<li><strong>${escapeHtml(s.reference)}</strong><pre>${escapeHtml(s.text)}</pre></li>`).join("")}</ul>
</div>`).join("\n")}
</section>`).join("\n");
  return header(view, "Case assessment: professional brief") + "\n" + body;
}

/** A standalone HTML page for the chosen view. Every value is escaped. */
export function renderCaseAssessmentHtml(view: CaseAssessmentView, kind: "parent" | "professional"): string {
  const content = kind === "parent" ? parentHtml(view) : professionalHtml(view);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Case assessment (${kind})</title>
<style>
body { font-family: system-ui, sans-serif; margin: 24px; line-height: 1.5; color: #111; }
h2 { font-size: 1.1rem; margin-top: 1.5rem; }
pre { white-space: pre-wrap; background: #f6f7f9; padding: 8px; }
blockquote { border-left: 3px solid #999; margin: 8px 0; padding-left: 8px; }
.point { margin-bottom: 1rem; }
footer { margin-top: 2rem; font-size: 0.9rem; }
${reportStampPrintStyles}</style>
</head>
<body>
${content}
<footer><p>${escapeHtml(kind === "parent" ? PARENT_ASSESSMENT_DISCLAIMER : ASSESSMENT_DISCLAIMER)}</p></footer>
</body>
</html>`;
}
