// TypeScript port of legal-intelligence-engine/src/reasoning/engine.py (LegalReasoningEngine.analyze)
// and the constants in src/models.py. Pure: the caller supplies the section rows, the authority
// citations and the "today" date. Behaviour is pinned by fixtures/reasoning.golden.json, exported
// from the Python engine with the date patched.

import { classifyDocumentStatements, sanitizeUntrustedText, type ClassifiedFact } from "./evidence";
import { checkCitations, eligibleSections, searchSections, verifySections, type LegalCitationResult, type SectionRow } from "./retrieval";

export const OperatingMode = {
  ASK_LEGAL_QUESTION: "mode_1_ask_legal_question",
  SOCIETY_COUNSEL: "mode_2_society_counsel",
  PARENT_COUNSEL: "mode_3_parent_counsel",
  NEUTRAL_JUDICIAL: "mode_4_neutral_judicial",
  COMPLIANCE_REVIEW: "mode_5_compliance_review",
  COMPREHENSIVE_ASSESSMENT: "mode_6_comprehensive_assessment",
  EXPLAIN_DOCUMENTS: "mode_7_explain_documents",
} as const;
export type OperatingMode = (typeof OperatingMode)[keyof typeof OperatingMode];

export const ProceduralStage = {
  INTAKE_INVESTIGATION: "intake_investigation",
  APPREHENSION: "apprehension",
  FIRST_HEARING: "first_hearing_5_day",
  TEMPORARY_CARE_CUSTODY: "temporary_care_custody",
  PROTECTION_FINDING: "protection_finding",
  DISPOSITION: "disposition",
  STATUS_REVIEW: "status_review",
  APPEAL: "appeal",
  COMPLAINT_CFSRB: "complaint_cfsrb",
} as const;
export type ProceduralStage = (typeof ProceduralStage)[keyof typeof ProceduralStage];

export const ComplianceClassification = {
  DOCUMENTED_COMPLIANCE: "Documented compliance",
  DOCUMENTED_POTENTIAL_NON_COMPLIANCE: "Documented potential non-compliance",
  CONFIRMED_DISCREPANCY: "Confirmed discrepancy between a requirement and established facts",
  POSSIBLE_CONCERN: "Possible concern requiring further evidence",
  INSUFFICIENT_INFORMATION: "Insufficient information",
  NOT_APPLICABLE: "Not applicable",
} as const;

export interface ChatRequest {
  query: string;
  mode?: OperatingMode;
  procedural_stage?: ProceduralStage;
  event_date?: string | null;
  case_id?: string | null;
  user_id?: string;
  document_text?: string | null;
}

export interface ReasoningStep {
  step_number: number;
  label: string;
  content: string;
}

export interface ChatResponse {
  active_mode: OperatingMode;
  active_mode_label: string;
  jurisdiction: string;
  applicable_law_date: string;
  procedural_stage: ProceduralStage;
  parent_friendly_view: Record<string, unknown>;
  professional_legal_view: Record<string, unknown>;
  citations: LegalCitationResult[];
  unverified_authorities: string[];
  evidence_classification: ClassifiedFact[];
  reasoning_framework_steps: ReasoningStep[];
  missing_information: string[];
  prompt_injection_detected: boolean;
  disclaimer: string;
}

export const MODE_LABELS: Record<OperatingMode, string> = {
  [OperatingMode.ASK_LEGAL_QUESTION]: "Mode 1 — Ask a Legal Question",
  [OperatingMode.SOCIETY_COUNSEL]: "Mode 2 — Society Counsel Perspective",
  [OperatingMode.PARENT_COUNSEL]: "Mode 3 — Parent Counsel Perspective",
  [OperatingMode.NEUTRAL_JUDICIAL]: "Mode 4 — Neutral Judicial Assessment",
  [OperatingMode.COMPLIANCE_REVIEW]: "Mode 5 — Society Compliance Review",
  [OperatingMode.COMPREHENSIVE_ASSESSMENT]: "Mode 6 — Comprehensive Legal Assessment",
  [OperatingMode.EXPLAIN_DOCUMENTS]: "Mode 7 — Explain My Documents",
};

export const STAGE_BURDEN_MAP: Record<ProceduralStage, [string, string]> = {
  [ProceduralStage.INTAKE_INVESTIGATION]: [
    "Reasonable and probable grounds to believe a child may be in need of protection (O. Reg. 156/18, s. 32; Eligibility Spectrum).",
    "Children's Aid Society (investigative threshold).",
  ],
  [ProceduralStage.APPREHENSION]: [
    "Reasonable and probable grounds to believe the child is in need of protection AND (for warrantless apprehension) substantial risk to the child's health or safety during the time needed for a hearing or warrant (CYFSA s. 81).",
    "Children's Aid Society / Peace Officer.",
  ],
  [ProceduralStage.FIRST_HEARING]: [
    "Prompt post-apprehension judicial review within 5 days (CYFSA s. 88(1); FLR Rule 33(1); K.L.W., 2000 SCC 48).",
    "Children's Aid Society.",
  ],
  [ProceduralStage.TEMPORARY_CARE_CUSTODY]: [
    "To remove or keep a child out of parental care during adjournment, the court must be satisfied on reasonable grounds that there is a risk the child is likely to suffer harm AND cannot be protected adequately by return or supervision (CYFSA s. 94(4)-(5)).",
    "Children's Aid Society (balance of probabilities on credible/trustworthy evidence).",
  ],
  [ProceduralStage.PROTECTION_FINDING]: [
    "Whether the child is in need of protection under a specific ground in CYFSA s. 74(2)(a)-(n) on a balance of probabilities.",
    "Children's Aid Society.",
  ],
  [ProceduralStage.DISPOSITION]: [
    "Order in the child's best interests (s. 74(3)) necessary to protect the child in the future, applying the least disruptive alternative principle (CYFSA ss. 1(2), 101(1)-(3)).",
    "Children's Aid Society (must justify why less restrictive options are inadequate).",
  ],
  [ProceduralStage.STATUS_REVIEW]: [
    "Whether the child remains in need of protection and what order is in the child's best interests (CYFSA ss. 113-115; 12/24-month limits under s. 122).",
    "Moving party / Children's Aid Society.",
  ],
  [ProceduralStage.APPEAL]: [
    "Error of law, palpable and overriding error of fact, or procedural unfairness; statutory appeal timelines apply.",
    "Appellant.",
  ],
  [ProceduralStage.COMPLAINT_CFSRB]: [
    "Whether the Society complied with complaint procedures (7-day response), right to be heard (s. 15(2)), or obligation to provide reasons (CYFSA ss. 119-120; CFSRB Rule 20.1).",
    "Complainant / Society records.",
  ],
};

export const LEGAL_DISCLAIMER =
  "CYFSA Navigator provides Ontario child protection legal information, research, and structured analysis. " +
  "It is not a licensed lawyer, does not provide legal advice, and cannot guarantee court outcomes. " +
  "Consult an Ontario family/child protection lawyer (or Legal Aid Ontario) for advice on your specific case.";

/** Code-point slice, matching Python's str[:n]. */
const cpSlice = (s: string, n: number): string => Array.from(s).slice(0, n).join("");

const tierOf = (e: ClassifiedFact): string => e.tier;

function build12StepFramework(
  query: string,
  stage: ProceduralStage,
  lawDate: string,
  citations: readonly LegalCitationResult[],
  evidence: readonly ClassifiedFact[],
  missing: readonly string[],
): ReasoningStep[] {
  const [testDesc, burdenParty] = STAGE_BURDEN_MAP[stage];
  const authList =
    citations
      .slice(0, 4)
      .map((c) => `${c.authority_name} (${c.section_number})`)
      .join(", ") || "No matching verified section retrieved.";
  return [
    { step_number: 1, label: "Jurisdiction", content: "Ontario, Canada (provincial child protection; federal FNIMCYFA applies if child is First Nations, Inuk, or Métis)." },
    { step_number: 2, label: "Relevant Date", content: `Evaluated under law in force on ${lawDate}.` },
    { step_number: 3, label: "Procedural Stage", content: `${stage} — Legal test: ${testDesc}` },
    { step_number: 4, label: "Legal Question", content: cpSlice(query, 220) },
    { step_number: 5, label: "Applicable Legislation & Historical Version", content: authList },
    { step_number: 6, label: "Required Statutory Elements", content: `Burden on: ${burdenParty}` },
    { step_number: 7, label: "Judicial Interpretations", content: "Evaluated against binding SCC/ONCA authority where retrieved (e.g., G.(J.), K.L.W., M.W. 2019 ONCA 316)." },
    { step_number: 8, label: "Evidence Evaluation", content: `Classified ${evidence.length} factual/evidentiary statements by reliability tier.` },
    { step_number: 9, label: "Competing Interpretations", content: "Balanced Society protection mandate (CYFSA s. 1(1)) against family autonomy & least disruptive course (s. 1(2))." },
    { step_number: 10, label: "Exceptions & Limitations", content: "Statutory exceptions, Indigenous placement priorities (FNIMCYFA s. 16), and Rule 3(5) best-interests extensions considered." },
    { step_number: 11, label: "Unverified / Missing Information", content: missing.length ? missing.join("; ") : "No critical procedural inputs flagged as missing." },
    { step_number: 12, label: "Source-Supported Assessment", content: "Conclusions grounded strictly in verified KB authorities and classified evidence." },
  ];
}

function societyCounselAnalysis(stage: ProceduralStage, citations: readonly LegalCitationResult[], evidence: readonly ClassifiedFact[]) {
  const [testDesc, burden] = STAGE_BURDEN_MAP[stage];
  const supporting = evidence
    .filter((e) => ["firsthand_observation", "documentary_evidence", "professional_opinion", "judicial_finding"].includes(tierOf(e)))
    .map((e) => e.statement);
  const contradicting = evidence.filter((e) => tierOf(e) === "disputed_fact").map((e) => e.statement);
  const allegationsOnly = evidence.filter((e) => ["allegation", "hearsay"].includes(tierOf(e))).map((e) => e.statement);
  return {
    perspective: "Society Counsel (CAS)",
    "1_legal_authority": citations.map((c) => `${c.authority_name} ${c.section_number} (${c.source_url})`),
    "2_elements_to_establish": testDesc,
    "3_burden_and_standard": `${burden} Standard: balance of probabilities (or reasonable grounds at interim/apprehension stage).`,
    "4_supporting_evidence": supporting.length
      ? supporting
      : ["No verified firsthand/documentary evidence provided in prompt; Society counsel would need affidavits with firsthand observations or business records (Ontario Evidence Act s. 35)."],
    "5_contradicting_evidence": contradicting.length
      ? contradicting
      : ["No explicit contradicting facts supplied; counsel must still disclose favourable/exculpatory material."],
    "6_missing_evidence": allegationsOnly.length
      ? allegationsOnly
      : ["Corroborating collateral records (medical, school, police), dated safety/risk assessments, and evidence that less disruptive alternatives were tried or inadequate."],
    "7_applicable_exceptions_and_counterarguments": [
      "Parent counsel will argue less disruptive supervision or kinship placement suffices (CYFSA ss. 1(2), 94(4), 101(2)).",
      "If child is Indigenous, FNIMCYFA ss. 14-16 prohibit apprehension solely for socio-economic conditions and mandate placement priority.",
    ],
    "8_proportionality_check": "Requested order must be the least disruptive option capable of protecting the child from demonstrated immediate or future risk of harm.",
  };
}

function parentCounselAnalysis(stage: ProceduralStage, evidence: readonly ClassifiedFact[]) {
  const hearsayOrAlleg = evidence.filter((e) => ["allegation", "hearsay"].includes(tierOf(e))).map((e) => e.statement);
  const opinions = evidence.filter((e) => tierOf(e) === "professional_opinion").map((e) => e.statement);
  return {
    perspective: "Parent Counsel",
    threshold_challenge: `Challenge whether the Society met the strict legal threshold for ${stage} rather than relying on generalized risk.`,
    evidentiary_weaknesses: hearsayOrAlleg.length
      ? hearsayOrAlleg
      : ["Scrutinize affidavits for hearsay without source/belief, stale historical allegations, or conclusions without underlying dates and observations."],
    qualified_expert_scrutiny: opinions.length
      ? opinions
      : ["Verify whether any mental health or capacity claim is backed by a qualified clinician's direct assessment rather than a worker's lay opinion."],
    less_disruptive_alternatives: [
      "Demand proof that in-home support services, safety planning, or kinship placement were genuinely evaluated (CYFSA ss. 1(2), 94(4), 101(2)).",
      "Evaluate protective parenting capacity of a non-offending parent.",
    ],
    procedural_and_rights_defences: [
      "Check 5-day apprehension court appearance (s. 88), Rule 33(1) deadlines, and full disclosure.",
      "Assess Charter s. 7 procedural fairness (G.(J.), K.L.W.) and Ontario Human Rights Code disability/accommodation duties.",
    ],
    proportionality_and_remedies:
      "Seek return of child (s. 94(2)(a)), supervision order (s. 94(2)(b)), expanded access, or Rule 16 opposition (M.W., 2019 ONCA 316).",
  };
}

function judicialAssessment(stage: ProceduralStage, evidence: readonly ClassifiedFact[]) {
  const [testDesc, burden] = STAGE_BURDEN_MAP[stage];
  const established = evidence.filter((e) => ["judicial_finding", "established_fact"].includes(tierOf(e))).map((e) => e.statement);
  const disputed = evidence.filter((e) => tierOf(e) === "disputed_fact").map((e) => e.statement);
  const unsupported = evidence.filter((e) => ["allegation", "hearsay"].includes(tierOf(e))).map((e) => e.statement);
  return {
    perspective: "Neutral Judicial Assessment (Simulated Framework — Not an Actual Judicial Finding)",
    applicable_legal_test: testDesc,
    burden_of_proof: burden,
    facts_established: established.length ? established : ["None independently established from the submitted text alone."],
    facts_disputed: disputed.length ? disputed : ["Any contested allegations in affidavits remain to be tested."],
    allegations_unsupported: unsupported.length ? unsupported : ["Statements lacking firsthand source or corroboration carry limited weight."],
    admissibility_and_weight:
      "At temporary care/custody (s. 94), credible and trustworthy evidence may be considered; at trial/summary judgment (M.W., 2019 ONCA 316), stricter evidentiary rules apply.",
    best_interests_and_proportionality:
      "Court must weigh child's views/wishes, continuity, cultural heritage (s. 74(3)), and whether less restrictive orders adequately protect the child.",
    outcome_note: "A court outcome cannot be guaranteed; additional sworn evidence, cross-examination, or disclosure could shift the balance.",
  };
}

function complianceReview(query: string, stage: ProceduralStage, evidence: readonly ClassifiedFact[]) {
  const findings = [
    {
      lifecycle_area: "Investigation & Safety/Risk Assessment",
      authority: "Ontario Child Protection Standards (2016), Standard 3; O. Reg. 156/18, s. 32",
      requirement: "Timely initiation, face-to-face interviews, collateral checks, Safety & Risk Assessments, and supervisory approval.",
      classification: ComplianceClassification.INSUFFICIENT_INFORMATION,
      note: "Requires Society case notes, dated Safety/Risk Assessments, and supervisor sign-off records to verify compliance.",
    },
    {
      lifecycle_area: "Apprehension & 5-Day Court Appearance",
      authority: "CYFSA ss. 81, 88(1); FLR Rule 33(1)",
      requirement: "Warrant or substantial-risk emergency grounds for apprehension; bring matter to court within 5 days.",
      classification: query.toLowerCase().includes("apprehen")
        ? ComplianceClassification.POSSIBLE_CONCERN
        : ComplianceClassification.INSUFFICIENT_INFORMATION,
      note: "Verify exact apprehension date/time, warrant status, and first court appearance date.",
    },
    {
      lifecycle_area: "Documentation & Recordkeeping",
      authority: "OCSWSSW Standards of Practice, Principle IV",
      requirement: "Distinguish direct observations from hearsay and clinical opinions in contemporaneous records.",
      classification: evidence.some((e) => tierOf(e) === "hearsay")
        ? ComplianceClassification.DOCUMENTED_POTENTIAL_NON_COMPLIANCE
        : ComplianceClassification.INSUFFICIENT_INFORMATION,
      note: "Hearsay or unattributed conclusions in submitted text should be cross-checked against original case notes.",
    },
    {
      lifecycle_area: "Complaints & Right to Be Heard",
      authority: "CYFSA ss. 15(2), 119-120; O. Reg. 155/18, ss. 22-23; CFSRB Rule 20.1",
      requirement: "7-day response to complaints; opportunity to be heard and reasons for decisions.",
      classification:
        stage !== ProceduralStage.COMPLAINT_CFSRB ? ComplianceClassification.NOT_APPLICABLE : ComplianceClassification.POSSIBLE_CONCERN,
      note: "Oversight avenues include Society ICRP, CFSRB, Ontario Ombudsman, and IPC (privacy).",
    },
  ];
  return {
    perspective: "Society Compliance & Accountability Review",
    findings,
    caution: "A possible concern or discrepancy is not a finding of proven misconduct without full primary records and adjudication.",
  };
}

function parentFriendlyView(
  mode: OperatingMode,
  stage: ProceduralStage,
  citations: readonly LegalCitationResult[],
  evidence: readonly ClassifiedFact[],
  missing: readonly string[],
) {
  const stagePlain: Record<ProceduralStage, string> = {
    [ProceduralStage.INTAKE_INVESTIGATION]: "the investigation stage (CAS is checking a report)",
    [ProceduralStage.APPREHENSION]: "an emergency removal (apprehension) of a child",
    [ProceduralStage.FIRST_HEARING]: "the first court appearance (within 5 days of removal)",
    [ProceduralStage.TEMPORARY_CARE_CUSTODY]: "a temporary care hearing (deciding where the child stays while the case continues)",
    [ProceduralStage.PROTECTION_FINDING]: "deciding if the child legally needs protection",
    [ProceduralStage.DISPOSITION]: "deciding the longer-term court order",
    [ProceduralStage.STATUS_REVIEW]: "a status review (checking if an existing court order should change or end)",
    [ProceduralStage.APPEAL]: "an appeal of a court decision",
    [ProceduralStage.COMPLAINT_CFSRB]: "a complaint about CAS services or decisions",
  };
  const sp = stagePlain[stage];
  const leadMap: Record<OperatingMode, string> = {
    [OperatingMode.ASK_LEGAL_QUESTION]: `Here is how Ontario child protection law works at ${sp}.`,
    [OperatingMode.SOCIETY_COUNSEL]: `At ${sp}, a CAS lawyer must prove specific legal rules with real evidence—not just guesses.`,
    [OperatingMode.PARENT_COUNSEL]: `At ${sp}, a parent's lawyer can challenge weak evidence and ask the judge for a less disruptive plan.`,
    [OperatingMode.NEUTRAL_JUDICIAL]: `At ${sp}, a judge looks at both sides' evidence and asks what keeps the child safe with the least disruption.`,
    [OperatingMode.COMPLIANCE_REVIEW]: `We can check whether CAS followed Ontario's mandatory rules and timelines at ${sp}.`,
    [OperatingMode.COMPREHENSIVE_ASSESSMENT]: `Here is the full picture at ${sp}—from CAS's side, the parent's side, the judge's test, and rule-compliance checks.`,
    [OperatingMode.EXPLAIN_DOCUMENTS]: `Here is what your document actually proves—and what is still just an unproven claim—at ${sp}.`,
  };

  const keyPoints = [
    "An allegation (a claim by CAS or someone else) is NOT the same as a proven fact or a judge's finding.",
    "CAS must consider the least disruptive option that still keeps the child safe (CYFSA s. 1(2)).",
    "Important exceptions apply: for example, First Nations, Inuit, and Métis children have extra federal protections and family/community placement priorities.",
  ];
  if (citations.length) {
    const top = citations[0];
    keyPoints.push(`Main rule that applies here: ${top.authority_name}, ${top.section_number} (${top.title}).`);
  }
  if (evidence.length) {
    const alleg = evidence.filter((e) => ["allegation", "hearsay"].includes(tierOf(e))).length;
    if (alleg) {
      keyPoints.push(`In the text you shared, ${alleg} statement(s) look like unproven claims or secondhand reports (hearsay), not proven facts.`);
    }
  }

  const nextSteps = [
    "Write down exact dates (when CAS called, visited, or removed the child, and your next court date).",
    "Ask your lawyer (or Legal Aid Ontario duty counsel) for full disclosure of CAS case notes and safety assessments.",
    "Keep copies of positive records (medical visits, school attendance, counselling, or support programs).",
  ];
  if (missing.length) nextSteps.unshift(`Gather missing details: ${missing[0]}`);

  return {
    reading_level_target: "Grade 6-8 Plain English",
    what_this_means_for_you: leadMap[mode],
    key_points: keyPoints,
    plain_language_definitions: {
      "Child in need of protection": "A legal test under CYFSA s. 74(2) asking if a child has been harmed or faces a real risk of harm.",
      "Least disruptive course of action": "The rule that CAS and the court should use the smallest intervention needed to keep the child safe.",
      Hearsay: "Secondhand information (for example, 'someone told the worker'), which is weaker than firsthand proof.",
    },
    practical_next_steps: nextSteps,
  };
}

export interface ReasoningInputs {
  rows: readonly SectionRow[];
  authorityCitations: readonly string[];
  /** Replaces Python's date.today(), so results are deterministic. Format YYYY-MM-DD. */
  today: string;
}

export function analyze(req: ChatRequest, inputs: ReasoningInputs): ChatResponse {
  const mode = req.mode ?? OperatingMode.ASK_LEGAL_QUESTION;
  const stage = req.procedural_stage ?? ProceduralStage.TEMPORARY_CARE_CUSTODY;
  const eventDate = req.event_date ?? null;

  const q = sanitizeUntrustedText(req.query);
  const d = sanitizeUntrustedText(req.document_text ?? "");
  const cleanQuery = q.cleaned;
  const cleanDoc = d.cleaned;
  const injectionDetected = q.detected || d.detected;

  const lawDate = eventDate || inputs.today;

  const searchText = `${cleanQuery} ${stage.replace(/_/g, " ")} ${cpSlice(cleanDoc, 400)}`;
  const retrieved = searchSections(inputs.rows, searchText, eventDate, 5);
  const citations = verifySections(inputs.rows, retrieved, eventDate);

  const { unverified } = checkCitations(`${cleanQuery} ${cleanDoc}`, eligibleSections(inputs.rows, eventDate), inputs.authorityCitations);

  let evidence = classifyDocumentStatements(cleanDoc, "User/Case Document");
  if (evidence.length === 0 && Array.from(cleanQuery).length > 80) {
    evidence = classifyDocumentStatements(cleanQuery, "User Query");
  }

  const missing: string[] = [];
  if (eventDate && citations.length === 0) missing.push("Historical applicability could not be verified from the available sources for the supplied date.");
  if (!eventDate) {
    missing.push(
      inputs.rows.some(row => row.provenance)
        ? "Exact event date not provided; using the most recent reviewed Ontario sources. Check for later amendments."
        : "Exact event date not provided; defaulting to current Ontario law (2026). Provide pre-2018 dates if historical CFSA applies.",
    );
  }
  const counselModes: OperatingMode[] = [
    OperatingMode.SOCIETY_COUNSEL,
    OperatingMode.PARENT_COUNSEL,
    OperatingMode.NEUTRAL_JUDICIAL,
    OperatingMode.COMPLIANCE_REVIEW,
    OperatingMode.COMPREHENSIVE_ASSESSMENT,
  ];
  if (counselModes.includes(mode) && !cleanDoc) {
    missing.push(
      "No affidavit, court order, or case note text attached; analysis reflects general Ontario statutory principles rather than file-specific proof.",
    );
  }

  const profView: Record<string, unknown> = {
    active_mode: MODE_LABELS[mode],
    procedural_stage_test: STAGE_BURDEN_MAP[stage][0],
    burden_of_proof: STAGE_BURDEN_MAP[stage][1],
    retrieved_authorities: citations.map((c) => ({
      authority: c.authority_name,
      section: c.section_number,
      title: c.title,
      effective_date: c.effective_date,
      historical_note: c.historical_note,
      ...(c.source_provenance ? { source_provenance: c.source_provenance } : {}),
      source_url: c.source_url,
    })),
  };

  switch (mode) {
    case OperatingMode.SOCIETY_COUNSEL:
      profView.analysis = societyCounselAnalysis(stage, citations, evidence);
      break;
    case OperatingMode.PARENT_COUNSEL:
      profView.analysis = parentCounselAnalysis(stage, evidence);
      break;
    case OperatingMode.NEUTRAL_JUDICIAL:
      profView.analysis = judicialAssessment(stage, evidence);
      break;
    case OperatingMode.COMPLIANCE_REVIEW:
      profView.analysis = complianceReview(cleanQuery, stage, evidence);
      break;
    case OperatingMode.COMPREHENSIVE_ASSESSMENT:
      profView.analysis = {
        society_counsel: societyCounselAnalysis(stage, citations, evidence),
        parent_counsel: parentCounselAnalysis(stage, evidence),
        judicial_assessment: judicialAssessment(stage, evidence),
        compliance_review: complianceReview(cleanQuery, stage, evidence),
      };
      break;
    case OperatingMode.EXPLAIN_DOCUMENTS:
      profView.analysis = {
        document_evidence_breakdown: evidence,
        warning:
          "Prior AI analyzer outputs (Basic Review, Forensic Deep Scan, Final Case Assessment) are classified as AI_INTERPRETATION and are NOT independent evidence.",
      };
      break;
    default:
      profView.analysis = {
        legal_education_summary: citations.map(
          (c) => `Applicable statute/rule: ${c.authority_name} ${c.section_number} — ${c.title}`,
        ),
        key_distinction:
          "Always distinguish statutory requirements (CYFSA/FLR), mandatory standards (Child Protection Standards 2016), and unproven allegations.",
      };
  }

  return {
    active_mode: mode,
    active_mode_label: MODE_LABELS[mode],
    jurisdiction: "Ontario, Canada",
    applicable_law_date: lawDate,
    procedural_stage: stage,
    parent_friendly_view: parentFriendlyView(mode, stage, citations, evidence, missing),
    professional_legal_view: profView,
    citations,
    unverified_authorities: unverified,
    evidence_classification: evidence,
    reasoning_framework_steps: build12StepFramework(cleanQuery, stage, lawDate, citations, evidence, missing),
    missing_information: missing,
    prompt_injection_detected: injectionDetected,
    disclaimer: LEGAL_DISCLAIMER,
  };
}
