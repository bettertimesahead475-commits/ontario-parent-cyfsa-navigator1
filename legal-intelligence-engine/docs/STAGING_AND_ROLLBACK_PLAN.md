# Staging Validation & Rollback Plan (Phases 4–6)

## 1. Staging Validation Gates (Must Pass Before Any Production Cutover)
1. **Automated Legal Regression Gate**: 100% pass rate on `tests/test_suite.py` and `tests/eval_dataset.json`.
2. **Qualified Ontario Legal Review**: Independent review by licensed Ontario child protection counsel of statutory summaries, exception handling, and Mode 2–5 reasoning outputs.
3. **Security & Isolation Audit**: Penetration test verifying cross-user/cross-case isolation, prompt-injection neutralization, and zero PII in audit logs.
4. **Analyzer Non-Regression Test**: Run existing *Basic Review*, *Forensic Deep Scan*, and *Final Case Assessment* smoke suite concurrently with chatbot load testing to confirm zero latency/error impact.

## 2. Controlled Rollout (Phase 6)
- Deploy behind feature flag `ENABLE_LEGAL_INTELLIGENCE_CHATBOT` (0% -> 5% internal -> 25% beta -> 100% only after explicit owner sign-off).
- Keep legacy chatbot endpoint live as instant fallback.

## 3. Instant Rollback Triggers & Procedure
- **Triggers**: Any analyzer degradation, >1% 5xx rate, citation-verifier failure, or cross-case access anomaly.
- **Rollback (< 30 seconds)**: Set `ENABLE_LEGAL_INTELLIGENCE_CHATBOT=false` and route `/api/chat` back to legacy handler. No database migrations are destructive to existing tables.
