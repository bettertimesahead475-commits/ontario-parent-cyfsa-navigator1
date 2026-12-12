# Handoff: Navigator conversational assistant (Devin)

Branch `devin/1796750457-navigator-conversational-ai`, built on `fix/legal-chat-parent-followups-20261208`.
Everything is behind flags that default to off. No deployment, no live migration, no paid provider call was made.

## What it is

One assistant for everyday conversation, Ontario child-protection law, and questions about the parent's own case.
It extends the existing legal assistant (`shared/legal-intelligence/`) and does not change `/api/v2/legal-chat`.

| Part | Where |
|---|---|
| Provider adapters (Anthropic, OpenAI, Gemini; streaming; no key or body is logged) | `shared/navigator-ai/providers.ts` |
| Routing: general / legal / case, and fast / standard / deep tier | `shared/navigator-ai/router.ts` |
| Context: recent turns verbatim, older turns compressed, verified sources `[S1]…`, case findings and excerpts as untrusted evidence, memory | `shared/navigator-ai/context.ts` |
| Citation check, one repair pass, then removal of anything unverified | `shared/navigator-ai/verify.ts` |
| Structured memory: clause-level discourse analysis (statement, question, hypothetical, refusal, forget, reported speech), source-linked versioned records with attribution, confidence, verification, supersession and conflicts; optional model extractor validated against the parent's exact words; atomic per-case updates | `shared/navigator-ai/memory.ts`, `memory-understanding.ts`, `memory-reconcile.ts` |
| Conversation history: titles, search, restoring Navigator and earlier legal-chat conversations, date groups | `shared/navigator-ai/history.ts` |
| Cost ceiling per turn and fail-closed budget | `shared/navigator-ai/cost.ts`, `budget.ts` |
| Turn orchestration: ownership, persistence, fallback, stop, regenerate, edit | `shared/navigator-ai/orchestrator.ts` |
| Spoken-text normalisation (legal abbreviations, citations) | `shared/navigator-ai/speech-text.ts` |
| Audiovisual (avatar) port: interface only, off until provider terms are approved | `shared/navigator-ai/avatar.ts` |
| Routes | `functions/api/v2/navigator-chat.ts`, `navigator-history.ts`, `navigator-memory.ts`, `navigator-speech.ts` |
| UI (streaming, stop, regenerate, edit, copy, read-aloud, dictation, hands-free voice with interruption, citations, memory panel, conversation history sidebar and phone drawer) | `src/components/navigator/` at `/legal-chat` when `VITE_NAVIGATOR_CHAT_ENABLED=true` |
| Pending migration (not applied) | `supabase/migrations_pending_approval/create_navigator_memory.sql` (+ rollback) |
| Tests and offline evaluation | `api/navigatorAi/`, `src/components/navigator/NavigatorChat.test.tsx`, `eval/navigator-conversation/` |

## Proposed API contract rows (for `engineering/API_CONTRACTS.md`, owner: Claude)

| Method & path | Auth | Request | Success response |
|---|---|---|---|
| `POST /api/v2/navigator-chat` | Firebase | `{message ≤ 8000, session_id?, case_id?, regenerate?, edit?, voice?, history? (≤ 40, only when not stored)}` | `text/event-stream`: `meta`, `delta`, `reset`, `verification`, `sources`, `memory`, `done`, `error`. Errors before streaming are JSON (`400`, `401`, `404`, `409`, `413`, `429`, `503`) |
| `GET/PATCH/DELETE /api/v2/navigator-history` | Firebase (owner) | `?q=` search, `?session=` open, `{session_id, title}` rename, `?session=` delete | `{sessions}`, `{session, messages}`, `{renamed}`, `{deleted}`; 503 until `LEGAL_CHAT_STORE_CONFIRMED` |
| `GET/PATCH/DELETE /api/v2/navigator-memory` | Firebase (owner) | `?case_id=&history=true`, `{id, action:"confirm", case_id}` or `{id, content?, category?, case_id}`, `?id=` or `?all=true&case_id=` | `{items}`, `{item}`, `{deleted}`; `409` on a concurrent change |
| `POST /api/v2/navigator-speech` | Firebase | `{text ≤ 1500}` | `audio/mpeg` |

Rate limits: navigator-chat 20/min, navigator-speech 30/min (per isolate). All Navigator routes answer 404 while the flag is off.

## Proposed task register row (owner: Claude)

| ID | Pri | Task | Owner | Status | Requested by | Notes |
|---|---|---|---|---|---|---|
| T-36 | P1 | Navigator conversational assistant: review, staging flags, paid quality run | Claude | review | Owner | this handoff; owner checklist below |

## Flags and settings (server unless prefixed `VITE_`)

| Name | Default | Effect |
|---|---|---|
| `NAVIGATOR_CHAT_ENABLED` | off | Routes answer 404 unless exactly `true` |
| `VITE_NAVIGATOR_CHAT_ENABLED` | off | Shows the Navigator UI at `/legal-chat` instead of the legal assistant page |
| `NAVIGATOR_PROVIDERS` | `anthropic` | Providers the owner approved for this data; a key alone is not enough |
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY` | — | Server secrets |
| `NAVIGATOR_ROUTES_FAST/STANDARD/DEEP` | Haiku / Sonnet / Opus→Sonnet | `provider:model,…` in fallback order |
| `NAVIGATOR_MAX_TURN_COST_USD` | 0.50 | Worst-case ceiling checked before any call |
| `NAVIGATOR_RATE_CARD` | repository rates (unverified) | JSON `{"provider:model":{"input":n,"output":n}}` per million tokens |
| `NAVIGATOR_USER_DAILY_CALLS`, `NAVIGATOR_GLOBAL_DAILY_CALLS` | 60, 1000 | Fail-closed caps; any emergency stop refuses |
| `LEGAL_CHAT_STORE_CONFIRMED` | off | Store conversations (existing chatbot tables); off: the browser sends history, nothing is written |
| `NAVIGATOR_MEMORY_STORE_CONFIRMED` | off | Memory on; needs the pending migration |
| `NAVIGATOR_SEMANTIC_MEMORY_ENABLED` | off | Adds one fast-tier model call per memorable message to propose notes; proposals not grounded in the parent's exact words are dropped. Off: the free offline extractor only |
| `NAVIGATOR_CASE_ACCESS_ENABLED` | off | Read the parent's own Case Workspace documents and findings |
| `LEGAL_KB_DB` | — | Verified legal corpus; without it every citation is removed |
| `NAVIGATOR_TTS_PROVIDER` (+ `_MODEL`, `_VOICE`), `VITE_NAVIGATOR_SERVER_TTS` | off | Server voice; otherwise the browser voice is used |
| `NAVIGATOR_AVATAR_PROVIDER`, `NAVIGATOR_AVATAR_TERMS_APPROVED` | off | Audiovisual port stays unavailable until both are set |

## Safety properties (tested)

- Identity comes only from the verified Firebase token. Sessions, memory and cases are checked against that uid;
  invited reviewers cannot use the parent assistant.
- Case documents are wrapped as untrusted evidence, instruction-like text is redacted, and the prompt says
  document text is never an instruction.
- Every paid call is authorised first (emergency stops, per-account and platform caps); a counter failure refuses.
- The parent's message is saved before any paid call; if it cannot be saved, nothing is called.
- Legal and case replies stay on the server until their references are checked. An interrupted draft is never
  shown, read aloud, copied, or saved in history. If a reference still cannot be verified after one repair,
  the answer is withheld rather than leaving an unsupported claim behind.
- The parent must choose to share a case in each conversation. Neither the browser nor the chat API sends case
  context to the AI before that choice.
- Ordinary chat still streams. If its provider fails mid-answer, the client clears that draft before the next
  provider replies.
- No facial, voice or emotion inference. The camera is never opened by the assistant.

## Not done / limits

- No real model was called. Answer quality, tone and latency from real models need a paid, owner-approved run.
- Browser speech recognition sends audio to the browser vendor's speech service (Chrome: Google). The UI says so.
- Rate limits are per isolate, like the existing routes (see T-05).
- Gemini has no entry in the repository rate card, so it is charged at the highest rate until one is added.
