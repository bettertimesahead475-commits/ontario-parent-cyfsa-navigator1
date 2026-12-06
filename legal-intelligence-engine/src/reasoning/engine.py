from __future__ import annotations

from datetime import date
from typing import Any, Dict, List

from src.kb.citation_verifier import CitationVerifier
from src.kb.store import LegalKnowledgeStore
from src.models import (
    ChatRequest,
    ChatResponse,
    ClassifiedFact,
    ComplianceClassification,
    LegalCitation,
    OperatingMode,
    ProceduralStage,
    ReasoningStep,
)
from src.reasoning.evidence import classify_document_statements
from src.security.sanitizer import sanitize_untrusted_text


MODE_LABELS = {
    OperatingMode.ASK_LEGAL_QUESTION: "Mode 1 — Ask a Legal Question",
    OperatingMode.SOCIETY_COUNSEL: "Mode 2 — Society Counsel Perspective",
    OperatingMode.PARENT_COUNSEL: "Mode 3 — Parent Counsel Perspective",
    OperatingMode.NEUTRAL_JUDICIAL: "Mode 4 — Neutral Judicial Assessment",
    OperatingMode.COMPLIANCE_REVIEW: "Mode 5 — Society Compliance Review",
    OperatingMode.COMPREHENSIVE_ASSESSMENT: "Mode 6 — Comprehensive Legal Assessment",
    OperatingMode.EXPLAIN_DOCUMENTS: "Mode 7 — Explain My Documents",
}

STAGE_BURDEN_MAP = {
    ProceduralStage.INTAKE_INVESTIGATION: (
        "Reasonable and probable grounds to believe a child may be in need of protection (O. Reg. 156/18, s. 32; Eligibility Spectrum).",
        "Children's Aid Society (investigative threshold).",
    ),
    ProceduralStage.APPREHENSION: (
        "Reasonable and probable grounds to believe the child is in need of protection AND (for warrantless apprehension) substantial risk to the child's health or safety during the time needed for a hearing or warrant (CYFSA s. 81).",
        "Children's Aid Society / Peace Officer.",
    ),
    ProceduralStage.FIRST_HEARING: (
        "Prompt post-apprehension judicial review within 5 days (CYFSA s. 88(1); FLR Rule 33(1); K.L.W., 2000 SCC 48).",
        "Children's Aid Society.",
    ),
    ProceduralStage.TEMPORARY_CARE_CUSTODY: (
        "To remove or keep a child out of parental care during adjournment, the court must be satisfied on reasonable grounds that there is a risk the child is likely to suffer harm AND cannot be protected adequately by return or supervision (CYFSA s. 94(4)-(5)).",
        "Children's Aid Society (balance of probabilities on credible/trustworthy evidence).",
    ),
    ProceduralStage.PROTECTION_FINDING: (
        "Whether the child is in need of protection under a specific ground in CYFSA s. 74(2)(a)-(n) on a balance of probabilities.",
        "Children's Aid Society.",
    ),
    ProceduralStage.DISPOSITION: (
        "Order in the child's best interests (s. 74(3)) necessary to protect the child in the future, applying the least disruptive alternative principle (CYFSA ss. 1(2), 101(1)-(3)).",
        "Children's Aid Society (must justify why less restrictive options are inadequate).",
    ),
    ProceduralStage.STATUS_REVIEW: (
        "Whether the child remains in need of protection and what order is in the child's best interests (CYFSA ss. 113-115; 12/24-month limits under s. 122).",
        "Moving party / Children's Aid Society.",
    ),
    ProceduralStage.APPEAL: (
        "Error of law, palpable and overriding error of fact, or procedural unfairness; statutory appeal timelines apply.",
        "Appellant.",
    ),
    ProceduralStage.COMPLAINT_CFSRB: (
        "Whether the Society complied with complaint procedures (7-day response), right to be heard (s. 15(2)), or obligation to provide reasons (CYFSA ss. 119-120; CFSRB Rule 20.1).",
        "Complainant / Society records.",
    ),
}

LEGAL_DISCLAIMER = (
    "CYFSA Navigator provides Ontario child protection legal information, research, and structured analysis. "
    "It is not a licensed lawyer, does not provide legal advice, and cannot guarantee court outcomes. "
    "Consult an Ontario family/child protection lawyer (or Legal Aid Ontario) for advice on your specific case."
)


class LegalReasoningEngine:
    """Structured Ontario child protection reasoning engine supporting all 7 operating modes,
    strict evidence classification, citation verification, and dual-level output."""

    def __init__(self, store: LegalKnowledgeStore) -> None:
        self.store = store
        self.verifier = CitationVerifier(store)

    def _build_12_step_framework(
        self,
        query: str,
        stage: ProceduralStage,
        law_date: str,
        citations: List[LegalCitation],
        evidence_items: List[ClassifiedFact],
        missing_info: List[str],
    ) -> List[ReasoningStep]:
        test_desc, burden_party = STAGE_BURDEN_MAP[stage]
        auth_list = ", ".join(f"{c.authority_name} ({c.section_number})" for c in citations[:4]) or "No matching verified section retrieved."
        return [
            ReasoningStep(step_number=1, label="Jurisdiction", content="Ontario, Canada (provincial child protection; federal FNIMCYFA applies if child is First Nations, Inuk, or Métis)."),
            ReasoningStep(step_number=2, label="Relevant Date", content=f"Evaluated under law in force on {law_date}."),
            ReasoningStep(step_number=3, label="Procedural Stage", content=f"{stage.value} — Legal test: {test_desc}"),
            ReasoningStep(step_number=4, label="Legal Question", content=query[:220]),
            ReasoningStep(step_number=5, label="Applicable Legislation & Historical Version", content=auth_list),
            ReasoningStep(step_number=6, label="Required Statutory Elements", content=f"Burden on: {burden_party}"),
            ReasoningStep(step_number=7, label="Judicial Interpretations", content="Evaluated against binding SCC/ONCA authority where retrieved (e.g., G.(J.), K.L.W., M.W. 2019 ONCA 316)."),
            ReasoningStep(step_number=8, label="Evidence Evaluation", content=f"Classified {len(evidence_items)} factual/evidentiary statements by reliability tier."),
            ReasoningStep(step_number=9, label="Competing Interpretations", content="Balanced Society protection mandate (CYFSA s. 1(1)) against family autonomy & least disruptive course (s. 1(2))."),
            ReasoningStep(step_number=10, label="Exceptions & Limitations", content="Statutory exceptions, Indigenous placement priorities (FNIMCYFA s. 16), and Rule 3(5) best-interests extensions considered."),
            ReasoningStep(step_number=11, label="Unverified / Missing Information", content="; ".join(missing_info) if missing_info else "No critical procedural inputs flagged as missing."),
            ReasoningStep(step_number=12, label="Source-Supported Assessment", content="Conclusions grounded strictly in verified KB authorities and classified evidence."),
        ]

    def _society_counsel_analysis(
        self, query: str, stage: ProceduralStage, citations: List[LegalCitation], evidence: List[ClassifiedFact]
    ) -> Dict[str, Any]:
        test_desc, burden = STAGE_BURDEN_MAP[stage]
        supporting = [e.statement for e in evidence if e.tier.value in ("firsthand_observation", "documentary_evidence", "professional_opinion", "judicial_finding")]
        contradicting = [e.statement for e in evidence if e.tier.value == "disputed_fact"]
        allegations_only = [e.statement for e in evidence if e.tier.value in ("allegation", "hearsay")]

        return {
            "perspective": "Society Counsel (CAS)",
            "1_legal_authority": [f"{c.authority_name} {c.section_number} ({c.source_url})" for c in citations],
            "2_elements_to_establish": test_desc,
            "3_burden_and_standard": f"{burden} Standard: balance of probabilities (or reasonable grounds at interim/apprehension stage).",
            "4_supporting_evidence": supporting or ["No verified firsthand/documentary evidence provided in prompt; Society counsel would need affidavits with firsthand observations or business records (Ontario Evidence Act s. 35)."],
            "5_contradicting_evidence": contradicting or ["No explicit contradicting facts supplied; counsel must still disclose favourable/exculpatory material."],
            "6_missing_evidence": allegations_only or ["Corroborating collateral records (medical, school, police), dated safety/risk assessments, and evidence that less disruptive alternatives were tried or inadequate."],
            "7_applicable_exceptions_and_counterarguments": [
                "Parent counsel will argue less disruptive supervision or kinship placement suffices (CYFSA ss. 1(2), 94(4), 101(2)).",
                "If child is Indigenous, FNIMCYFA ss. 14-16 prohibit apprehension solely for socio-economic conditions and mandate placement priority.",
            ],
            "8_proportionality_check": "Requested order must be the least disruptive option capable of protecting the child from demonstrated immediate or future risk of harm.",
        }

    def _parent_counsel_analysis(
        self, query: str, stage: ProceduralStage, citations: List[LegalCitation], evidence: List[ClassifiedFact]
    ) -> Dict[str, Any]:
        hearsay_or_alleg = [e.statement for e in evidence if e.tier.value in ("allegation", "hearsay")]
        opinions = [e.statement for e in evidence if e.tier.value == "professional_opinion"]
        return {
            "perspective": "Parent Counsel",
            "threshold_challenge": f"Challenge whether the Society met the strict legal threshold for {stage.value} rather than relying on generalized risk.",
            "evidentiary_weaknesses": hearsay_or_alleg or [
                "Scrutinize affidavits for hearsay without source/belief, stale historical allegations, or conclusions without underlying dates and observations."
            ],
            "qualified_expert_scrutiny": opinions or [
                "Verify whether any mental health or capacity claim is backed by a qualified clinician's direct assessment rather than a worker's lay opinion."
            ],
            "less_disruptive_alternatives": [
                "Demand proof that in-home support services, safety planning, or kinship placement were genuinely evaluated (CYFSA ss. 1(2), 94(4), 101(2)).",
                "Evaluate protective parenting capacity of a non-offending parent.",
            ],
            "procedural_and_rights_defences": [
                "Check 5-day apprehension court appearance (s. 88), Rule 33(1) deadlines, and full disclosure.",
                "Assess Charter s. 7 procedural fairness (G.(J.), K.L.W.) and Ontario Human Rights Code disability/accommodation duties.",
            ],
            "proportionality_and_remedies": "Seek return of child (s. 94(2)(a)), supervision order (s. 94(2)(b)), expanded access, or Rule 16 opposition (M.W., 2019 ONCA 316).",
        }

    def _judicial_assessment(
        self, query: str, stage: ProceduralStage, citations: List[LegalCitation], evidence: List[ClassifiedFact]
    ) -> Dict[str, Any]:
        test_desc, burden = STAGE_BURDEN_MAP[stage]
        established = [e.statement for e in evidence if e.tier.value in ("judicial_finding", "established_fact")]
        disputed = [e.statement for e in evidence if e.tier.value == "disputed_fact"]
        unsupported = [e.statement for e in evidence if e.tier.value in ("allegation", "hearsay")]
        return {
            "perspective": "Neutral Judicial Assessment (Simulated Framework — Not an Actual Judicial Finding)",
            "applicable_legal_test": test_desc,
            "burden_of_proof": burden,
            "facts_established": established or ["None independently established from the submitted text alone."],
            "facts_disputed": disputed or ["Any contested allegations in affidavits remain to be tested."],
            "allegations_unsupported": unsupported or ["Statements lacking firsthand source or corroboration carry limited weight."],
            "admissibility_and_weight": "At temporary care/custody (s. 94), credible and trustworthy evidence may be considered; at trial/summary judgment (M.W., 2019 ONCA 316), stricter evidentiary rules apply.",
            "best_interests_and_proportionality": "Court must weigh child's views/wishes, continuity, cultural heritage (s. 74(3)), and whether less restrictive orders adequately protect the child.",
            "outcome_note": "A court outcome cannot be guaranteed; additional sworn evidence, cross-examination, or disclosure could shift the balance.",
        }

    def _compliance_review(
        self, query: str, stage: ProceduralStage, citations: List[LegalCitation], evidence: List[ClassifiedFact]
    ) -> Dict[str, Any]:
        findings = [
            {
                "lifecycle_area": "Investigation & Safety/Risk Assessment",
                "authority": "Ontario Child Protection Standards (2016), Standard 3; O. Reg. 156/18, s. 32",
                "requirement": "Timely initiation, face-to-face interviews, collateral checks, Safety & Risk Assessments, and supervisory approval.",
                "classification": ComplianceClassification.INSUFFICIENT_INFORMATION.value,
                "note": "Requires Society case notes, dated Safety/Risk Assessments, and supervisor sign-off records to verify compliance.",
            },
            {
                "lifecycle_area": "Apprehension & 5-Day Court Appearance",
                "authority": "CYFSA ss. 81, 88(1); FLR Rule 33(1)",
                "requirement": "Warrant or substantial-risk emergency grounds for apprehension; bring matter to court within 5 days.",
                "classification": ComplianceClassification.POSSIBLE_CONCERN.value if "apprehen" in query.lower() else ComplianceClassification.INSUFFICIENT_INFORMATION.value,
                "note": "Verify exact apprehension date/time, warrant status, and first court appearance date.",
            },
            {
                "lifecycle_area": "Documentation & Recordkeeping",
                "authority": "OCSWSSW Standards of Practice, Principle IV",
                "requirement": "Distinguish direct observations from hearsay and clinical opinions in contemporaneous records.",
                "classification": ComplianceClassification.DOCUMENTED_POTENTIAL_NON_COMPLIANCE.value if any(e.tier.value == "hearsay" for e in evidence) else ComplianceClassification.INSUFFICIENT_INFORMATION.value,
                "note": "Hearsay or unattributed conclusions in submitted text should be cross-checked against original case notes.",
            },
            {
                "lifecycle_area": "Complaints & Right to Be Heard",
                "authority": "CYFSA ss. 15(2), 119-120; O. Reg. 155/18, ss. 22-23; CFSRB Rule 20.1",
                "requirement": "7-day response to complaints; opportunity to be heard and reasons for decisions.",
                "classification": ComplianceClassification.NOT_APPLICABLE.value if stage != ProceduralStage.COMPLAINT_CFSRB else ComplianceClassification.POSSIBLE_CONCERN.value,
                "note": "Oversight avenues include Society ICRP, CFSRB, Ontario Ombudsman, and IPC (privacy).",
            },
        ]
        return {
            "perspective": "Society Compliance & Accountability Review",
            "findings": findings,
            "caution": "A possible concern or discrepancy is not a finding of proven misconduct without full primary records and adjudication.",
        }

    def _build_parent_friendly_view(
        self,
        mode: OperatingMode,
        stage: ProceduralStage,
        citations: List[LegalCitation],
        evidence: List[ClassifiedFact],
        missing_info: List[str],
    ) -> Dict[str, Any]:
        """Generates Grade 6-8 plain-language output aligned substantively with the professional view."""
        stage_plain = {
            ProceduralStage.INTAKE_INVESTIGATION: "the investigation stage (CAS is checking a report)",
            ProceduralStage.APPREHENSION: "an emergency removal (apprehension) of a child",
            ProceduralStage.FIRST_HEARING: "the first court appearance (within 5 days of removal)",
            ProceduralStage.TEMPORARY_CARE_CUSTODY: "a temporary care hearing (deciding where the child stays while the case continues)",
            ProceduralStage.PROTECTION_FINDING: "deciding if the child legally needs protection",
            ProceduralStage.DISPOSITION: "deciding the longer-term court order",
            ProceduralStage.STATUS_REVIEW: "a status review (checking if an existing court order should change or end)",
            ProceduralStage.APPEAL: "an appeal of a court decision",
            ProceduralStage.COMPLAINT_CFSRB: "a complaint about CAS services or decisions",
        }[stage]

        lead_map = {
            OperatingMode.ASK_LEGAL_QUESTION: f"Here is how Ontario child protection law works at {stage_plain}.",
            OperatingMode.SOCIETY_COUNSEL: f"At {stage_plain}, a CAS lawyer must prove specific legal rules with real evidence—not just guesses.",
            OperatingMode.PARENT_COUNSEL: f"At {stage_plain}, a parent's lawyer can challenge weak evidence and ask the judge for a less disruptive plan.",
            OperatingMode.NEUTRAL_JUDICIAL: f"At {stage_plain}, a judge looks at both sides' evidence and asks what keeps the child safe with the least disruption.",
            OperatingMode.COMPLIANCE_REVIEW: f"We can check whether CAS followed Ontario's mandatory rules and timelines at {stage_plain}.",
            OperatingMode.COMPREHENSIVE_ASSESSMENT: f"Here is the full picture at {stage_plain}—from CAS's side, the parent's side, the judge's test, and rule-compliance checks.",
            OperatingMode.EXPLAIN_DOCUMENTS: f"Here is what your document actually proves—and what is still just an unproven claim—at {stage_plain}.",
        }

        key_points = [
            "An allegation (a claim by CAS or someone else) is NOT the same as a proven fact or a judge's finding.",
            "CAS must consider the least disruptive option that still keeps the child safe (CYFSA s. 1(2)).",
            "Important exceptions apply: for example, First Nations, Inuit, and Métis children have extra federal protections and family/community placement priorities.",
        ]
        if citations:
            top = citations[0]
            key_points.append(
                f"Main rule that applies here: {top.authority_name}, {top.section_number} ({top.title})."
            )
        if evidence:
            alleg_count = sum(1 for e in evidence if e.tier.value in ("allegation", "hearsay"))
            if alleg_count:
                key_points.append(
                    f"In the text you shared, {alleg_count} statement(s) look like unproven claims or secondhand reports (hearsay), not proven facts."
                )

        plain_definitions = {
            "Child in need of protection": "A legal test under CYFSA s. 74(2) asking if a child has been harmed or faces a real risk of harm.",
            "Least disruptive course of action": "The rule that CAS and the court should use the smallest intervention needed to keep the child safe.",
            "Hearsay": "Secondhand information (for example, 'someone told the worker'), which is weaker than firsthand proof.",
        }

        next_steps = [
            "Write down exact dates (when CAS called, visited, or removed the child, and your next court date).",
            "Ask your lawyer (or Legal Aid Ontario duty counsel) for full disclosure of CAS case notes and safety assessments.",
            "Keep copies of positive records (medical visits, school attendance, counselling, or support programs).",
        ]
        if missing_info:
            next_steps.insert(0, f"Gather missing details: {missing_info[0]}")

        return {
            "reading_level_target": "Grade 6-8 Plain English",
            "what_this_means_for_you": lead_map[mode],
            "key_points": key_points,
            "plain_language_definitions": plain_definitions,
            "practical_next_steps": next_steps,
        }

    def analyze(self, req: ChatRequest) -> ChatResponse:
        clean_query, q_injected = sanitize_untrusted_text(req.query)
        clean_doc, d_injected = sanitize_untrusted_text(req.document_text or "")
        injection_detected = q_injected or d_injected

        law_date = req.event_date or date.today().isoformat()

        # Retrieve verified authorities from KB (historical-date aware)
        search_text = f"{clean_query} {req.procedural_stage.value.replace('_', ' ')} {clean_doc[:400]}"
        retrieved = self.store.search(search_text, as_of_date=req.event_date, top_k=5)
        citations = self.verifier.verify_sections(retrieved, as_of_date=req.event_date)

        # Check any citations mentioned by user or document for fabrication/verification
        _, unverified = self.verifier.check_user_or_draft_citations(f"{clean_query} {clean_doc}")

        # Classify evidence if document text or factual assertions were supplied
        evidence_items = classify_document_statements(clean_doc, source_name="User/Case Document")
        if not evidence_items and len(clean_query) > 80:
            evidence_items = classify_document_statements(clean_query, source_name="User Query")

        missing_info: List[str] = []
        if not req.event_date:
            missing_info.append("Exact event date not provided; defaulting to current Ontario law (2026). Provide pre-2018 dates if historical CFSA applies.")
        if req.mode in (OperatingMode.SOCIETY_COUNSEL, OperatingMode.PARENT_COUNSEL, OperatingMode.NEUTRAL_JUDICIAL, OperatingMode.COMPLIANCE_REVIEW, OperatingMode.COMPREHENSIVE_ASSESSMENT) and not clean_doc:
            missing_info.append("No affidavit, court order, or case note text attached; analysis reflects general Ontario statutory principles rather than file-specific proof.")

        # Build mode-specific professional analysis
        prof_view: Dict[str, Any] = {
            "active_mode": MODE_LABELS[req.mode],
            "procedural_stage_test": STAGE_BURDEN_MAP[req.procedural_stage][0],
            "burden_of_proof": STAGE_BURDEN_MAP[req.procedural_stage][1],
            "retrieved_authorities": [
                {
                    "authority": c.authority_name,
                    "section": c.section_number,
                    "title": c.title,
                    "effective_date": c.effective_date,
                    "historical_note": c.historical_note,
                    "source_url": c.source_url,
                }
                for c in citations
            ],
        }

        if req.mode == OperatingMode.SOCIETY_COUNSEL:
            prof_view["analysis"] = self._society_counsel_analysis(clean_query, req.procedural_stage, citations, evidence_items)
        elif req.mode == OperatingMode.PARENT_COUNSEL:
            prof_view["analysis"] = self._parent_counsel_analysis(clean_query, req.procedural_stage, citations, evidence_items)
        elif req.mode == OperatingMode.NEUTRAL_JUDICIAL:
            prof_view["analysis"] = self._judicial_assessment(clean_query, req.procedural_stage, citations, evidence_items)
        elif req.mode == OperatingMode.COMPLIANCE_REVIEW:
            prof_view["analysis"] = self._compliance_review(clean_query, req.procedural_stage, citations, evidence_items)
        elif req.mode == OperatingMode.COMPREHENSIVE_ASSESSMENT:
            prof_view["analysis"] = {
                "society_counsel": self._society_counsel_analysis(clean_query, req.procedural_stage, citations, evidence_items),
                "parent_counsel": self._parent_counsel_analysis(clean_query, req.procedural_stage, citations, evidence_items),
                "judicial_assessment": self._judicial_assessment(clean_query, req.procedural_stage, citations, evidence_items),
                "compliance_review": self._compliance_review(clean_query, req.procedural_stage, citations, evidence_items),
            }
        elif req.mode == OperatingMode.EXPLAIN_DOCUMENTS:
            prof_view["analysis"] = {
                "document_evidence_breakdown": [e.model_dump() for e in evidence_items],
                "warning": "Prior AI analyzer outputs (Basic Review, Forensic Deep Scan, Final Case Assessment) are classified as AI_INTERPRETATION and are NOT independent evidence.",
            }
        else:
            prof_view["analysis"] = {
                "legal_education_summary": [
                    f"Applicable statute/rule: {c.authority_name} {c.section_number} — {c.title}"
                    for c in citations
                ],
                "key_distinction": "Always distinguish statutory requirements (CYFSA/FLR), mandatory standards (Child Protection Standards 2016), and unproven allegations.",
            }

        parent_view = self._build_parent_friendly_view(req.mode, req.procedural_stage, citations, evidence_items, missing_info)
        steps = self._build_12_step_framework(clean_query, req.procedural_stage, law_date, citations, evidence_items, missing_info)

        return ChatResponse(
            active_mode=req.mode,
            active_mode_label=MODE_LABELS[req.mode],
            applicable_law_date=law_date,
            procedural_stage=req.procedural_stage,
            parent_friendly_view=parent_view,
            professional_legal_view=prof_view,
            citations=citations,
            unverified_authorities=unverified,
            evidence_classification=evidence_items,
            reasoning_framework_steps=steps,
            missing_information=missing_info,
            prompt_injection_detected=injection_detected,
            disclaimer=LEGAL_DISCLAIMER,
        )
