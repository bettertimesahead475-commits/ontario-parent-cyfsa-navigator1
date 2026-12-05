from __future__ import annotations

import re
from typing import Dict, List, Optional, Tuple

from src.kb.store import LegalKnowledgeStore
from src.models import LegalCitation


class CitationVerifier:
    """Verifies statutory, regulatory, rule, and case citations against the authoritative KB
    and flags unverified or potentially fabricated references."""

    # Patterns for Ontario child protection citations
    CYFSA_SEC_RE = re.compile(r"\b(?:CYFSA|Child,\s*Youth\s*and\s*Family\s*Services\s*Act)\s*(?:(?:,\s*)?s\.?|section)\s*(\d+(?:\.\d+)?(?:\(\d+\))?)", re.IGNORECASE)
    RULE_RE = re.compile(r"\bRule\s*(\d+(?:\(\d+\))?)", re.IGNORECASE)
    CASE_CIT_RE = re.compile(r"\b(\d{4}\s+(?:SCC|ONCA|ONSC|ONCJ)\s+\d+|\[\d{4}\]\s+\d+\s+S\.C\.R\.\s+\d+)\b")

    def __init__(self, store: LegalKnowledgeStore) -> None:
        self.store = store

    def verify_sections(
        self,
        retrieved_sections: List[Dict],
        as_of_date: Optional[str] = None,
    ) -> List[LegalCitation]:
        citations: List[LegalCitation] = []
        for sec in retrieved_sections:
            db_sec = self.store.get_section(sec["section_id"])
            if not db_sec:
                continue
            hist_note = None
            if db_sec["superseded_date"]:
                hist_note = f"Historical/repealed provision (superseded {db_sec['superseded_date']})."
            elif as_of_date and db_sec["effective_date"] > as_of_date:
                hist_note = f"Not yet in force on {as_of_date} (effective {db_sec['effective_date']})."

            citations.append(
                LegalCitation(
                    section_id=db_sec["section_id"],
                    authority_name=db_sec["authority_title"],
                    section_number=db_sec["section_number"],
                    title=db_sec["title"],
                    tier=db_sec["tier"],
                    hierarchy_level=db_sec["hierarchy_level"],
                    effective_date=db_sec["effective_date"],
                    superseded_date=db_sec.get("superseded_date"),
                    source_url=db_sec["source_url"],
                    verified=True,
                    historical_note=hist_note,
                    relevance_explanation=f"Retrieved from authoritative {db_sec['short_name']} ({db_sec['citation']}).",
                )
            )
        return citations

    def check_user_or_draft_citations(self, text: str) -> Tuple[List[str], List[str]]:
        """Scans text for cited CYFSA sections, Family Law Rules, or case citations
        and checks whether they exist in the verified KB."""
        verified: List[str] = []
        unverified: List[str] = []

        with self.store._connect() as conn:
            all_secs = [dict(r) for r in conn.execute("SELECT section_number, authority_id FROM sections").fetchall()]
            all_auths = [dict(r) for r in conn.execute("SELECT citation, title FROM authorities").fetchall()]

        known_sec_nums = {s["section_number"].lower().replace(" ", "") for s in all_secs}
        known_citations = " ".join(a["citation"] for a in all_auths)

        for match in self.CYFSA_SEC_RE.finditer(text):
            sec_ref = match.group(1).lower().replace(" ", "")
            base_num = sec_ref.split("(")[0]
            if any(k == sec_ref or k.startswith(base_num + "(") or k == base_num for k in known_sec_nums):
                verified.append(f"CYFSA s. {match.group(1)}")
            else:
                unverified.append(f"CYFSA s. {match.group(1)} [UNVERIFIED — not in current verified corpus]")

        for match in self.RULE_RE.finditer(text):
            rule_ref = f"rule{match.group(1).lower()}".replace(" ", "")
            base_rule = rule_ref.split("(")[0]
            if any(k == rule_ref or k.startswith(base_rule + "(") for k in known_sec_nums):
                verified.append(f"Family Law Rules Rule {match.group(1)}")
            else:
                unverified.append(f"Rule {match.group(1)} [UNVERIFIED — not in current verified corpus]")

        for match in self.CASE_CIT_RE.finditer(text):
            cit = match.group(1)
            if cit in known_citations:
                verified.append(cit)
            else:
                unverified.append(f"{cit} [UNVERIFIED — citation not verified in authoritative KB]")

        return sorted(set(verified)), sorted(set(unverified))
