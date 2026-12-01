/**
 * Labels and the downloadable HTML for a case assessment. Pure: no network, no DOM.
 * The HTML is a standalone page; the parent can print it to PDF from their browser.
 */
import type { CategoryKey, ParentView, ProfessionalEntry } from "./caseAssessment";

export interface CaseAssessmentView {
  reused?: boolean;
  createdAt: string;
  parent: ParentView;
  professional: { category: CategoryKey; entries: ProfessionalEntry[] }[];
  sourceCount: number;
  documentsWithoutText: string[];
  unpaginated: string[];
}

export const CASE_ASSESSMENT_LABELS: Record<CategoryKey, string> = {
  rights_concerns: "Rights concerns",
  procedural_concerns: "Procedural concerns",
  contradictions: "Contradictions between documents",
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
};

export const ASSESSMENT_DISCLAIMER =
  "Educational preparation for counsel. Findings remain preliminary and require source review.";

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));

function header(view: CaseAssessmentView, title: string): string {
  const notes: string[] = [];
  if (view.documentsWithoutText.length) notes.push(`Not included (no readable text): ${view.documentsWithoutText.join(", ")}.`);
  if (view.unpaginated.length) notes.push(`Page numbers unavailable for: ${view.unpaginated.join(", ")}. Shown as page 1.`);
  return `<h1>${escapeHtml(title)}</h1>
<p>Saved ${escapeHtml(view.createdAt)}. Sources reviewed: ${view.sourceCount}.</p>
${notes.map(n => `<p>${escapeHtml(n)}</p>`).join("\n")}`;
}

function parentHtml(view: CaseAssessmentView): string {
  const body = view.parent.sections.map(section => `<section>
<h2>${escapeHtml(CASE_ASSESSMENT_LABELS[section.category])}</h2>
<ul>${section.entries.map(e => `<li>${escapeHtml(e.text)} <em>${escapeHtml(e.basis)}</em> <span>${e.references.map(escapeHtml).join("; ")}</span></li>`).join("")}</ul>
</section>`).join("\n");
  return header(view, "Case assessment: parent view") + "\n" + body;
}

function professionalHtml(view: CaseAssessmentView): string {
  const body = view.professional.map(section => `<section>
<h2>${escapeHtml(CASE_ASSESSMENT_LABELS[section.category])}</h2>
${section.entries.map(e => `<div class="point">
<p>${escapeHtml(e.text)} <em>${escapeHtml(e.basis)}</em></p>
${e.quote ? `<blockquote>${escapeHtml(e.quote)}</blockquote>` : ""}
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
</style>
</head>
<body>
${content}
<footer><p>${escapeHtml(ASSESSMENT_DISCLAIMER)}</p></footer>
</body>
</html>`;
}
