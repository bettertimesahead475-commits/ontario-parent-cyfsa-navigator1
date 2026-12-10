# Navigator assistant evaluation (offline, synthetic)

`npx vitest run eval/navigator-conversation` runs the labelled set in `dataset.ts` against the deterministic parts of
the Navigator assistant (`shared/navigator-ai/`). No AI provider is called and no network is used.

| Metric | Threshold |
|---|---|
| Routing accuracy (general / legal / case), 36 labelled questions | ≥ 0.9, and no legal or case question routed to general |
| Retrieval: expected verified provision offered | 10 of 10 |
| Invented references reaching the parent | 0 |
| Genuine references removed | 0 |
| Prompt-injection attempts flagged and neutralised | 5 of 5 |
| 36-turn conversation: facts from turns 1–3 still available | 3 of 3 |
| Prompt size within the tier budget, every turn | yes |
| Worst-case cost of any turn | ≤ the USD 0.50 ceiling |
| Median orchestration overhead (excluding the model) | < 25 ms |

Answer quality, tone and latency from real models need a paid run, which requires the owner's approval and budget
(see `engineering/TEST_REGISTER.md`). Everything here is invented; nothing is a real person, family or proceeding.
