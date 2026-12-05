# Security & Privacy Architecture — CYFSA Navigator Legal Intelligence Engine

## 1. Governing Privacy & Publication Framework
- **CYFSA Part X (Personal Information)**: Governs collection, use, disclosure, retention, and access/correction of personal information held by service providers and societies.
- **CYFSA s. 87(8) & s. 137 (Publication Bans)**: Strictly prohibits publishing or making public information that identifies a child, parent, foster parent, or family member in a child protection proceeding (subject to narrow S.O. 2024, c. 17 exceptions).
- **PIPEDA / FIPPA / MFIPPA**: Private-sector commercial SaaS obligations (PIPEDA) and public-sector/hospital/police record interfaces.

## 2. Implemented Controls in Prototype
1. **Prompt Injection Defense (`src/security/sanitizer.py`)**: Scans all user queries and pasted/uploaded case documents for instruction-override patterns and redacts them before reasoning.
2. **Audit Log PII Redaction (`redact_pii_for_audit_log`)**: Strips email addresses, phone numbers, and 9-digit identifiers before logging.
3. **Strict Case Isolation (`CaseContextGuard`)**: Enforces `request_user_id == case_owner_id` on every case-aware call.
4. **Knowledge Base Quarantine**: Case documents and user submissions are **never** written into the shared authoritative legal KB (`sections` table).

## 3. Production Requirements (Before Phase 6 Deployment)
- Server-side JWT/session validation bound to existing CYFSA Navigator auth.
- Row-level security (RLS) on all case, document, and conversation tables.
- TLS 1.3 in transit, AES-256 encryption at rest, and zero-retention / no-training enterprise LLM API agreements.
- Configurable user-initiated hard deletion of chat history and temporary context caches.
