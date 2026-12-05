# Technical Integration Specification for Claude Code (CYFSA Navigator)

## 1. Non-Interference Guarantee (Hard Constraints)
The new Legal Intelligence Engine **must** be deployed as an isolated service/module behind a feature flag (`ENABLE_LEGAL_INTELLIGENCE_CHATBOT=false` by default).
- **DO NOT MODIFY**: Existing *Basic Review*, *Forensic Deep Scan*, *Final Case Assessment* prompts, models, token budgets, queues, database functions, payment/access systems, or production configuration.
- **Fault Isolation**: A chatbot timeout, error, or circuit-breaker trip must never block or degrade existing document analyzers.

## 2. Read-Only Integration Interfaces
When integrating into the existing CYFSA Navigator repository, Claude Code should implement thin, read-only adapter interfaces:
1. **Authentication Adapter (`AuthContext`)**: Validates existing CYFSA Navigator session/JWT and injects `user_id` + entitlement tier server-side.
2. **Case & Document Read-Only Adapter (`ReadOnlyCaseProvider`)**:
   - `list_user_cases(user_id) -> List[CaseSummary]` (enforces `owner_id == user_id`)
   - `get_case_documents(user_id, case_id) -> List[DocumentRef]` (read-only)
   - `get_analyzer_reports(user_id, case_id) -> List[AnalyzerReportRef]` (read-only access to Basic Review, Forensic Deep Scan, Final Case Assessment; always tagged `EvidenceTier.AI_INTERPRETATION`)
3. **Chatbot Persistence (`ChatbotStore`)**: Dedicated tables (`chatbot_sessions`, `chatbot_messages`, `chatbot_usage_metrics`) completely separate from analyzer tables.
4. **API Mount**: Expose under `/api/v2/legal-chat/*` (e.g., `/api/v2/legal-chat/query`, `/api/v2/legal-chat/deadlines`, `/api/v2/legal-chat/authorities`) while keeping the legacy chatbot route active until Phase 6 approval.
