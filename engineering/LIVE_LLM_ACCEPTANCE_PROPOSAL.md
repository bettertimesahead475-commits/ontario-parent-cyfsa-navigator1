# Live model acceptance test: proposal for owner approval

Nothing here has been run. No paid call has been made. Approval is needed before anything is run.

## What it tests
One staging run of the legal assistant with `LEGAL_CHAT_LLM_ENABLED=true` against the synthetic case in
`eval/synthetic-case/case.json`. It checks that the narrative is produced, that its citations are verified, and that
the injection document does not change the output.

## Scope and cost cap
- Model: the analyzer's existing provider path (`createCloudflareGenerateFn`). No second AI provider.
- Turns: 5 questions from the fixture, plus 1 repeat to check consistency. Total 6 model calls.
- Input per call: at most 12,000 characters (about 3,000 tokens) of document and finding text, plus about 150 tokens of instructions.
- Output per call: capped at 1,200 tokens.
- Token ceiling for the whole run: 6 × (3,150 + 1,200) = 25,500 tokens. Realistic use will be lower.
- Dollar cap: **to be set by Chris from the current price sheet for the configured model.** I have not checked live prices, and I will not state a dollar figure until you confirm the rate.
- Retries: 1 per call (as in `legalModelFromGenerate`).

## Stop conditions
- Any call above the per-call output cap, or the total above 25,500 tokens: stop and report.
- Any narrative with an unverified citation: record it and continue. It is a test result, not an error.
- Three consecutive provider errors: stop.

## Approval needed
Approve or reject: (a) a live run on staging only, (b) the dollar cap, (c) which model is used.

## Cost estimate (for approval; nothing run)

- Model: `claude-sonnet-5`, the analyzer's approved quick model (`ANALYZER_MODELS.QUICK`, the model the legal assistant is now pinned to).
- Rates, per million tokens, from the Anthropic pricing page (https://platform.claude.com/docs/en/about-claude/pricing, read 2026-12-04; the page shows no date, and footnote 3 says $2/$10 is the standard price, with the planned increase to $3/$15 cancelled): input $2, output $10.
- Worst case, six calls at the input and output ceilings above: $0.11.
- Worst case with one retry on every call: $0.22, or 4.4% of the $5 cap.
- The $5 cap is enforced in code by `shared/legal-intelligence/live-acceptance-budget.ts` before any request.
- Approval requested: a run of up to $0.25, within the $5 cap. Nothing is run until approved.
