# Reviewed Legal Assistant starter release

This candidate answers selected general child-protection procedure questions from the reviewed starter corpus. It does not open private cases, accept case documents, give historical advice, calculate filing dates, or call a paid model. It stores questions and public source summaries in the signed-in account’s existing chat history, not in a document vault. The chat screen tells users not to submit personal information.

For a dedicated staging target, bind its own `LEGAL_KB_DB`, verify all seven section IDs and content hashes with the staged seed, and supply an independently verified test-only Supabase store. Do not point staging at production. The authenticated browser test uses synthetic identities and persists only in memory; it is not evidence that production identity or store credentials work.

After feature-specific approval, verify the production target and history tables with their existing access rules, seed the **public statute summaries only** in the production Legal Assistant D1, and deploy with both frontend build settings:

- `VITE_LEGAL_CHAT_ENABLED=true`
- `VITE_LEGAL_CHAT_REVIEWED_STARTER=true`

Keep runtime `LEGAL_CHAT_LLM_ENABLED=false`; enable `LEGAL_CHAT_ENABLED=true`, `LEGAL_CHAT_STORE_CONFIRMED=true`, and set `LEGAL_CHAT_VERIFIED_CORPUS_VERSION=on-cyfsa-part-v-starter-2026-12-06` only once the live D1 and persistence preflight gates pass. The named corpus must match the reviewed source hashes or the answer route fails closed. Do not provision any Navigator-owned storage for case documents or reports as part of this release.

Verify with a dedicated signed-in account: send an ordinary general question about the first hearing; check the plain-language s. 88 answer and official citation; reload and reopen the transcript; confirm a second account cannot read it; confirm questions outside the current starter corpus are not answered as verified. Use no client records or paid provider calls. Disable the feature with `LEGAL_CHAT_ENABLED=false` or roll back the Pages deployment if acceptance fails.
