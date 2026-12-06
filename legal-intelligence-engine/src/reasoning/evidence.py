from __future__ import annotations

import re
from typing import List

from src.models import ClassifiedFact, EvidenceTier


def classify_document_statements(document_text: str, source_name: str = "Submitted Document") -> List[ClassifiedFact]:
    """Parses case text into distinct statements and classifies each into strict evidentiary tiers.
    Never treats allegations, hearsay, or prior AI analyzer summaries as established facts."""
    if not document_text.strip():
        return []

    sentences = [s.strip() for s in re.split(r"(?<=[.!?])\s+|\n+", document_text) if len(s.strip()) > 12]
    classified: List[ClassifiedFact] = []

    for idx, stmt in enumerate(sentences[:25], start=1):
        lower = stmt.lower()
        ref = f"{source_name}, item {idx}"

        if any(k in lower for k in ("the court found", "judge ordered", "endorsement", "justice ", "it is ordered")):
            tier = EvidenceTier.JUDICIAL_FINDING
            note = "Judicial finding or court order; verify against signed court endorsement/order."
        elif any(k in lower for k in ("dispute", "denies", "denied", "mother states", "father states", "parent says", "contradicts")):
            tier = EvidenceTier.DISPUTED_FACT
            note = "Contested factual assertion; requires corroboration or cross-examination."
        elif any(k in lower for k in ("reported that", "told the worker", "police advised", "collateral", "neighbour said", "teacher reported", "according to")):
            tier = EvidenceTier.HEARSAY
            note = "Secondhand / hearsay report; weight depends on necessity, reliability, and firsthand corroboration."
        elif any(k in lower for k in ("dr.", "psychiatrist", "psychologist", "physician", "assessment concluded", "clinical opinion", "diagnosis")):
            tier = EvidenceTier.PROFESSIONAL_OPINION
            note = "Professional opinion; check author's qualifications, scope, and underlying factual foundation."
        elif any(k in lower for k in ("alleges", "alleged", "concern that", "society claims", "risk of", "believes")):
            tier = EvidenceTier.ALLEGATION
            note = "Unproven allegation; not an established fact unless admitted or found by a judge."
        elif any(k in lower for k in ("observed", "saw ", "visited the home", "spoke directly", "personally witnessed")):
            tier = EvidenceTier.FIRSTHAND_OBSERVATION
            note = "Purported firsthand observation; subject to credibility, context, and cross-examination."
        elif any(k in lower for k in ("basic review", "forensic deep scan", "final case assessment", "ai report")):
            tier = EvidenceTier.AI_INTERPRETATION
            note = "Prior AI analyzer output — NOT independent evidence; must be verified against original records."
        elif any(k in lower for k in ("exhibit", "hospital record", "school attendance", "police occurrence", "lab report")):
            tier = EvidenceTier.DOCUMENTARY_EVIDENCE
            note = "Documentary record; verify authenticity, completeness, and business-record admissibility (Ontario Evidence Act s. 35)."
        else:
            tier = EvidenceTier.ALLEGATION
            note = "Unverified statement; treated as an allegation or background claim pending primary proof."

        classified.append(
            ClassifiedFact(
                statement=stmt,
                tier=tier,
                source_reference=ref,
                reliability_note=note,
            )
        )

    return classified
