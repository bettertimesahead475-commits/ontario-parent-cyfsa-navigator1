# Estimated Operating Costs & Efficiency Design

## 1. Cost-Control Architecture
1. **Deterministic Offloading (\$0 LLM cost)**: Deadline calculations (`Rule 3`, `Rule 33(1)`, `s. 88`, `s. 122`), citation verification, and SQLite hybrid RAG retrieval run deterministically without LLM tokens.
2. **Version-Aware Caching**: Verified statutory summaries and frequent Mode 1 educational answers are cached by `(section_id, corpus_version, mode)` to eliminate repeat synthesis calls.
3. **Model Routing by Complexity (Proposed Production Layer)**:
   - **Tier A (Lightweight Model)**: Mode 1 simple legal questions, Mode 7 plain-language summaries.
   - **Tier B (Reasoning Model)**: Modes 2–5 adversarial/judicial/compliance analysis on multi-document case contexts.
   - **Tier C (Multi-Perspective Synthesis)**: Mode 6 comprehensive assessments with strict token budgets and timeouts.

## 2. Estimated Per-Request Operating Costs (USD, 2026 Indicative API Pricing)
| Request Tier | Typical Input / Output Tokens | Deterministic / Cached Share | Estimated Cost / Query |
| :--- | :--- | :--- | :--- |
| **Simple Legal Question (Mode 1)** | ~1,200 in / ~400 out | High (RAG + cache) | ~\$0.0005 – \$0.002 |
| **Deadline Calculation** | 0 LLM tokens | 100% deterministic | \$0.0000 |
| **Detailed Legal Research (Modes 2–5)** | ~4,000 in / ~1,200 out | RAG + Citation Verifier | ~\$0.008 – \$0.025 |
| **Comprehensive Assessment (Mode 6)** | ~8,000 in / ~2,500 out | RAG + Evidence Classifier | ~\$0.025 – \$0.075 |

*Note: Exact production costs depend on the selected LLM provider, prompt caching hit rate, and document length. Independent per-user rate limits and circuit breakers protect existing analyzer budgets.*
