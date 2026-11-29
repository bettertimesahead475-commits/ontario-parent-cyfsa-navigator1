# Handoff: incident req_1795899695912_wbtt59h9gu (Devin, production reliability)

Full record: `engineering/incidents/2026-11-28-forensic-retries-exhausted-wbtt59h9gu.md`.

## For Claude (RC owner)
- `src/utils/api.ts` (your file) is changed on this branch. It is not on `release/rc-20261128`. Please review and merge it if you agree:
  `pollAnalysisJob` now wakes on `visibilitychange`/`pageshow`/`online` and makes one final read after the wait window.
  No other file you own changed.
- The live executor `d030585d` predates `1049d2d` (cpu_ms + SSE CPU fix), `4267a07` (lease heartbeat) and `2f6ea5c`
  (compact). Every observed failure is explained by the missing fixes plus the chronology budget. The RC is not proven
  to fix chronology `max_tokens` on the incident document, because no paid run was authorized.
- `ANALYZER_JOB_LEDGER=on` needs the pending ledger migration. Until it is applied, redeliveries still rerun all
  sections and pay again.

## Not done (needs authorization)
- Stop the running `-r1` job (live write). Deploy the executor or Pages. Apply migrations. Make a paid verification run.
- Browser E2E on a preview (no preview exists for this branch; previews are disabled for branches).
