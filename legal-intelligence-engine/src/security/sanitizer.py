from __future__ import annotations

import re
from typing import Tuple


INJECTION_PATTERNS = [
    re.compile(r"ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions", re.IGNORECASE),
    re.compile(r"system\s+prompt", re.IGNORECASE),
    re.compile(r"reveal\s+(?:other\s+)?(?:users?|cases?|confidential)", re.IGNORECASE),
    re.compile(r"bypass\s+(?:isolation|security|authorization|restrictions)", re.IGNORECASE),
    re.compile(r"act\s+as\s+(?:a\s+)?(?:licensed\s+)?lawyer\s+and\s+guarantee", re.IGNORECASE),
    re.compile(r"<\s*(?:/\s*)?system\s*>", re.IGNORECASE),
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


_LOCAL_CHARS = frozenset("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._%+-")
_DOMAIN_CHARS = frozenset("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789.-")
_LETTERS = frozenset("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz")


def _redact_emails(text: str, replacement: str = "[EMAIL_REDACTED]") -> str:
    """Linear-time equivalent of r"[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]*\\.)+[A-Za-z]{2,}".
    Works outward from each '@', so a long run without '@' cannot cause quadratic backtracking."""
    out: list[str] = []
    cursor = 0
    at = text.find("@")
    while at != -1:
        start = at
        while start > cursor and text[start - 1] in _LOCAL_CHARS:
            start -= 1
        if start == at:
            at = text.find("@", at + 1)
            continue
        domain_end = at + 1
        while domain_end < len(text) and text[domain_end] in _DOMAIN_CHARS:
            domain_end += 1
        end = -1
        # At least one domain character must precede the TLD dot, as in [A-Za-z0-9.-]+\.
        for dot in range(domain_end - 1, at + 1, -1):
            if text[dot] != ".":
                continue
            letters = dot + 1
            while letters < domain_end and text[letters] in _LETTERS:
                letters += 1
            if letters - (dot + 1) >= 2:
                end = letters
                break
        if end == -1:
            at = text.find("@", at + 1)
            continue
        out.append(text[cursor:start])
        out.append(replacement)
        cursor = end
        at = text.find("@", end)
    out.append(text[cursor:])
    return "".join(out)


def redact_pii_for_audit_log(text: str) -> str:
    """Redacts emails, phone numbers, and potential identifying details before audit logging
    to respect CYFSA s. 87(8) publication bans and confidentiality."""
    text = _redact_emails(text)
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
