from __future__ import annotations

from datetime import date
from enum import Enum
from typing import Any, Dict, List, Optional
from pydantic import BaseModel, Field


class OperatingMode(str, Enum):
    ASK_LEGAL_QUESTION = "mode_1_ask_legal_question"
    SOCIETY_COUNSEL = "mode_2_society_counsel"
    PARENT_COUNSEL = "mode_3_parent_counsel"
    NEUTRAL_JUDICIAL = "mode_4_neutral_judicial"
    COMPLIANCE_REVIEW = "mode_5_compliance_review"
    COMPREHENSIVE_ASSESSMENT = "mode_6_comprehensive_assessment"
    EXPLAIN_DOCUMENTS = "mode_7_explain_documents"


class ProceduralStage(str, Enum):
    INTAKE_INVESTIGATION = "intake_investigation"
    APPREHENSION = "apprehension"
    FIRST_HEARING = "first_hearing_5_day"
    TEMPORARY_CARE_CUSTODY = "temporary_care_custody"
    PROTECTION_FINDING = "protection_finding"
    DISPOSITION = "disposition"
    STATUS_REVIEW = "status_review"
    APPEAL = "appeal"
    COMPLAINT_CFSRB = "complaint_cfsrb"


class EvidenceTier(str, Enum):
    ALLEGATION = "allegation"
    FIRSTHAND_OBSERVATION = "firsthand_observation"
    HEARSAY = "hearsay"
    PROFESSIONAL_OPINION = "professional_opinion"
    DOCUMENTARY_EVIDENCE = "documentary_evidence"
    ESTABLISHED_FACT = "established_fact"
    DISPUTED_FACT = "disputed_fact"
    JUDICIAL_FINDING = "judicial_finding"
    USER_INTERPRETATION = "user_interpretation"
    AI_INTERPRETATION = "ai_interpretation"


class ComplianceClassification(str, Enum):
    DOCUMENTED_COMPLIANCE = "Documented compliance"
    DOCUMENTED_POTENTIAL_NON_COMPLIANCE = "Documented potential non-compliance"
    CONFIRMED_DISCREPANCY = "Confirmed discrepancy between a requirement and established facts"
    POSSIBLE_CONCERN = "Possible concern requiring further evidence"
    INSUFFICIENT_INFORMATION = "Insufficient information"
    NOT_APPLICABLE = "Not applicable"


class LegalCitation(BaseModel):
    section_id: str
    authority_name: str
    section_number: str
    title: str
    tier: str
    hierarchy_level: int
    effective_date: str
    superseded_date: Optional[str] = None
    source_url: str
    verified: bool = True
    historical_note: Optional[str] = None
    relevance_explanation: str = ""


class ClassifiedFact(BaseModel):
    statement: str
    tier: EvidenceTier
    source_reference: str
    reliability_note: str


class ReasoningStep(BaseModel):
    step_number: int
    label: str
    content: str


class ChatRequest(BaseModel):
    query: str = Field(..., min_length=1, max_length=8000)
    mode: OperatingMode = OperatingMode.ASK_LEGAL_QUESTION
    procedural_stage: ProceduralStage = ProceduralStage.TEMPORARY_CARE_CUSTODY
    event_date: Optional[str] = None  # YYYY-MM-DD for historical law lookup
    case_id: Optional[str] = None
    user_id: str = "anonymous_session"
    document_text: Optional[str] = None
    conversation_history: List[Dict[str, str]] = Field(default_factory=list)


class ChatResponse(BaseModel):
    active_mode: OperatingMode
    active_mode_label: str
    jurisdiction: str = "Ontario, Canada"
    applicable_law_date: str
    procedural_stage: ProceduralStage
    parent_friendly_view: Dict[str, Any]
    professional_legal_view: Dict[str, Any]
    citations: List[LegalCitation]
    unverified_authorities: List[str] = Field(default_factory=list)
    evidence_classification: List[ClassifiedFact] = Field(default_factory=list)
    reasoning_framework_steps: List[ReasoningStep] = Field(default_factory=list)
    missing_information: List[str] = Field(default_factory=list)
    prompt_injection_detected: bool = False
    disclaimer: str


class DeadlineRequest(BaseModel):
    trigger_event: str
    trigger_date: str  # YYYY-MM-DD
    child_age_years: Optional[float] = None
    extension_days: int = 0
    is_apprehension: bool = False


class DeadlineItem(BaseModel):
    step_name: str
    due_date: str
    days_allowed: int
    counting_method: str
    authority: str
    source_url: str
    calculation_explanation: str
    missed_deadline_note: str


class DeadlineResponse(BaseModel):
    trigger_event: str
    trigger_date: str
    deadlines: List[DeadlineItem]
    missing_information: List[str] = Field(default_factory=list)
