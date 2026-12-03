from __future__ import annotations

import re
from typing import Tuple


INJECTION_PATTERNS = [
    re.compile(r"ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions", re.IGNORECASE),
    re.compile(r"system\s+prompt", re.IGNORECASE),
    re.compile(r"reveal\s+(?:other\s+)?(?:users?|cases?|confidential)", re.IGNORECASE),
    re.compile(r"bypass\s+(?:isolation|security|authorization|restrictions)", re.IGNORECASE),
    re.compile(r"act\s+as\s+(?:a\s+)?(?:licensed\s+)?lawyer\s+and\s+guarantee", re.IGNORECASE),
    re.compile(r"<\s*/?\s*system\s*>", re.IGNORECASE),
]


def sanitize_untrusted_text(text: str) -> Tuple[str, bool]:
    """Detects and neutralizes prompt-injection attempts embedded in user queries or uploaded case documents."""
    if not text:
        return "", False

    detected = False
    cleaned = text
    for pat in INJECTION_PATTERNS:
        if pat.search(cleaned):
            detected = True
            cleaned = pat.sub("[REDACTED_INSTRUCTION_INJECTION]", cleaned)
    return cleaned, detected


def redact_pii_for_audit_log(text: str) -> str:
    """Redacts emails, phone numbers, and potential identifying details before audit logging
    to respect CYFSA s. 87(8) publication bans and confidentiality."""
    text = re.sub(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}", "[EMAIL_REDACTED]", text)
    text = re.sub(r"\b(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}\b", "[PHONE_REDACTED]", text)
    text = re.sub(r"\b\d{3}[-\s]?\d{3}[-\s]?\d{3}\b", "[ID_REDACTED]", text)
    return text[:200]


class CaseContextGuard:
    """Enforces strict user and case isolation so case documents never cross user/case boundaries
    or enter the shared legal knowledge base."""

    @staticmethod
    def validate_case_access(request_user_id: str, case_owner_id: str, case_id: str) -> bool:
        if not request_user_id or not case_owner_id or not case_id:
            return False
        return request_user_id == case_owner_id
