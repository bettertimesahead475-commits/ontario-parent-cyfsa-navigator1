# Perplexity Orchestrator for Navigator

Navigator uses its installed Anthropic TypeScript SDK with a fixed base URL, so calls use Perplexity's Anthropic-compatible Messages endpoint. The existing streaming Analyzer parser, evidence validation, model entitlement checks and customer credit rules stay in place. No Perplexity SDK or web-search dependency is needed. Perplexity bills the API organization owning the key. This integration does not connect to saved Claude or Perplexity chat sessions.

## Local synthetic check (no case data)

Create a project key at [Perplexity API Console](https://console.perplexity.ai). Export the key privately in your own terminal as `PERPLEXITY_API_KEY`, without writing it into shell history or source control. In Bash: `read -rsp 'Perplexity API key: ' PERPLEXITY_API_KEY; echo; export PERPLEXITY_API_KEY`. In PowerShell 7+: `$env:PERPLEXITY_API_KEY = Read-Host 'Perplexity API key' -MaskInput`.

From the checkout:

```sh
npm ci
node --import tsx scripts/checkPerplexityOrchestrator.ts --list-models
node --import tsx scripts/checkPerplexityOrchestrator.ts "$PERPLEXITY_ORCHESTRATOR_MODEL"
```

Set `PERPLEXITY_ORCHESTRATOR_MODEL` to an exact ID returned by the first command, or pass that ID directly. The smoke command makes one minimal Messages call using a fixed synthetic prompt, after checking the catalog with the same credential; it prints no response text or credential. A 401 means check authentication, 402 means check tier or credits, and 429 means wait at least the reported retry interval before retrying. The live catalog is checked before each inference; organization-specific data-retention/model rules can still block an otherwise listed model. No automatic model substitutions.

## Server configuration

- `NAVIGATOR_LLM_PROVIDER=perplexity-orchestrator` opts into routing. Leave it unset to keep existing direct Anthropic inference.
- `PERPLEXITY_API_KEY` is a server secret. Configure only on the isolated Cloudflare staging Pages/Worker target when approved. Never include it in a Vite variable or a committed configuration.
- `PERPLEXITY_ORCHESTRATOR_MODEL` selects a model for unbranded routes such as Legal Assistant narrative, case summaries/timeline and marketing drafts. `PERPLEXITY_ORCHESTRATOR_MODEL_MAP` optionally overrides by existing logical model ID; supply a JSON object. For branded Quick/Forensic and reanalysis paths, explicitly map the configured Claude models to their exact corresponding `anthropic/<existing-id>` catalog IDs. Do not add a model the key's catalog did not return; if the corresponding model is unavailable the request fails without fallback. Analyzer labels and capacity tiers must be revised before selling a different model in those modes.
- `PERPLEXITY_ORCHESTRATOR_ALLOW_CASE_DATA` is off by default. Leave it off for the initial pilot. Do not enable it without separate approval, authenticated staging validation, review of provider terms, and an appropriate secret/billing limit. The fixed synthetic provider-check route does not need that setting. Marketing drafts may use the selected provider without it; prompts must not contain private customer or case information.
- OCR/audio processing stays on its existing Google/Gemini path. Retrieval from the reviewed law collection and database writes stay in Navigator. This does not alter the separate budget-gated case-document review candidate, production bindings, or any database.

Local checks: `npm run lint`, `npm test`, `npm run build`.
Reference: [Orchestrator quickstart](https://docs.perplexity.ai/docs/orchestrator/quickstart), [Messages contract](https://docs.perplexity.ai/api-reference/gateway-messages-post), [tier-aware model catalog](https://docs.perplexity.ai/docs/orchestrator/models), [rate-limit handling](https://docs.perplexity.ai/docs/orchestrator/routing-and-reliability).
