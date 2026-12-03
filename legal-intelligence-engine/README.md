# CYFSA Navigator — Ontario Child Protection Legal Intelligence Engine (Standalone Prototype)

An independently testable, modular legal intelligence engine designed to eventually replace the existing chatbot on **CYFSA Navigator** (`https://www.cyfsanavigator.com`) without modifying or risking the existing document analyzers (*Basic Review*, *Forensic Deep Scan*, *Final Case Assessment*).

## Quick Start

```bash
cd cyfsa_navigator_engine
PYTHONPATH=. python3 -m unittest tests/test_suite.py -v
python3 run_server.py
```

Open `http://127.0.0.1:8000` in your browser to use the interactive 7-mode chatbot, toggle between **Parent-Friendly View (Grade 6–8)** and **Professional Legal View**, and test the deterministic **Deadline Calculator**.

## Architecture Overview
- `data/legal_authority_inventory.json` — Hierarchical inventory of Ontario & federal child protection authorities.
- `data/seed_corpus.json` — Verified seed corpus with effective dates, historical versions (`CFSA s. 37(2)`), and official URLs.
- `src/kb/store.py` — Versioned SQLite knowledge base with hybrid keyword + TF-IDF + exact-section retrieval and historical date filtering.
- `src/kb/ingestion.py` — Quarantined `learning_queue` ingestion with duplicate detection and human-review gating.
- `src/kb/citation_verifier.py` — Citation verifier & `[UNVERIFIED]` authority detector.
- `src/deadlines/calculator.py` — Deterministic Ontario Family Law Rules (`Rule 3`, `Rule 33(1)`) & `CYFSA` (`s. 88`, `s. 119`, `s. 122`) deadline calculator.
- `src/reasoning/evidence.py` — 10-tier evidence classifier (separating allegations, hearsay, firsthand observations, opinions, judicial findings, and prior AI outputs).
- `src/reasoning/engine.py` — 7-mode reasoning engine implementing the 12-step legal reasoning framework.
- `src/security/sanitizer.py` — Prompt-injection sanitizer, audit-log PII redactor (`CYFSA s. 87(8)`), and `CaseContextGuard`.
- `docs/` — Security & Privacy, Operating Costs, Knowledge Maintenance, Claude Code Integration Spec, Staging & Rollback Plan, and Limitations.
