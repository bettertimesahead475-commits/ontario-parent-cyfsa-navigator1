# Unresolved Legal, Technical, and Operational Limitations

In accordance with Directive Section 21, this document clearly distinguishes **completed working functionality** from **proposed/pending items**:

## 1. Completed in Standalone Prototype
- Verified legal authority inventory (`data/legal_authority_inventory.json`) and seed corpus (`data/seed_corpus.json`).
- Versioned SQLite KB with hybrid retrieval, historical effective-date filtering, and quarantined `learning_queue` (`src/kb/`).
- Citation verifier & unverified/fabricated citation detector (`src/kb/citation_verifier.py`).
- Deterministic Ontario Family Law Rules (`Rule 3`, `Rule 33(1)`) & `CYFSA` (`s. 88`, `s. 119`, `s. 122`) deadline calculator (`src/deadlines/calculator.py`).
- 10-tier evidence classifier (`src/reasoning/evidence.py`) and 7-mode reasoning engine (`src/reasoning/engine.py`).
- Prompt-injection sanitizer, audit-log PII redactor, and `CaseContextGuard` (`src/security/sanitizer.py`).
- Working FastAPI backend + interactive HTML/JS UI (`src/api/app.py`, `web/index.html`) and passing automated `unittest` suite (`tests/test_suite.py`).

## 2. Unresolved Limitations & Blockers
1. **Corpus Completeness**: The current SQLite KB contains a curated, verified **seed subset** of key CYFSA, FLR, FNIMCYFA, O. Reg. 155/18 & 156/18, OCPS 2016, CFSRB, OCSWSSW, and SCC/ONCA authorities. Full-text ingestion of every CYFSA subsection, all Ontario regulations, and comprehensive CanLII case law could not be automated from the sandbox because outbound internet access in `execute_bash` is disabled.
2. **Offline Deterministic Synthesis vs. Production LLM**: The prototype's reasoning engine runs deterministically offline so it is 100% testable without paid API keys. Production deployment requires connecting an enterprise LLM synthesis layer (with zero-data-retention guarantees) on top of this RAG + citation-verifier + deadline backbone.
3. **Qualified Ontario Legal Review**: The system has passed automated unit/evaluation tests, **not** formal review by a licensed Ontario child protection lawyer. It must not be represented as professionally validated until that review is completed.
4. **Live CYFSA Navigator Auth/DB Binding**: The prototype uses a standalone SQLite DB and session placeholder; live integration with CYFSA Navigator's auth, case workspace, and read-only analyzer reports awaits Phase 5 evaluation by Claude Code against the production repository.
