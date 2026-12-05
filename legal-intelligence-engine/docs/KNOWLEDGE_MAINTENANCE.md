# Knowledge Maintenance & Continuous Learning Process

## 1. Authoritative Ingestion Rules
- Only official primary sources (`ontario.ca/laws`, `laws-lois.justice.gc.ca`, `decisions.scc-csc.ca`, `ontariocourts.ca`, `canlii.org`, `tribunalsontario.ca`, `ocswssw.org`, `lso.ca`, `oacas.org`) are eligible for promotion.
- **Zero Contamination Rule**: AI-generated conclusions, unverified user prompts, and private case documents must never enter the authoritative `sections` table.

## 2. Amendment & Historical Version Workflow
1. **Monitor & Submit**: New bills (e.g., *Supporting Children's Futures Act, 2024*), O. Reg. amendments, or appellate decisions are submitted via `LegalIngestionPipeline.submit_to_learning_queue()`.
2. **Quarantine**: Entries remain `pending_human_review` until reviewed by qualified Ontario child protection counsel or a designated legal editor.
3. **Preserve History**: When promoting an amendment via `promote_verified_section(..., supersedes_section_id=...)`, the prior section is never deleted—its `superseded_date` is set to the amendment's `effective_date` so historical queries (e.g., pre-April 30, 2018 CFSA events) continue to retrieve the law in force at that time.
4. **Regression Gating**: Every promoted update must pass `tests/test_suite.py` and `tests/eval_dataset.json` before a new `corpus_version` tag is released.
