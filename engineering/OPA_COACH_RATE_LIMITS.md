# OPA Coach rate limits (approved defaults)

Status: **approved by Chris (2026-12-05, owner authorization item 8); in code on branch `claude/port-remaining-api-routes`
(PR #233, head 3df5c94), not yet deployed.** The approved values are the defaults below, plus the input caps in
"Input size caps". Production enablement still needs the release approval in `engineering/RELEASE_CHECKLIST.md`.

## What is limited

The OPA Coach is the free `family-advocate` focus of `POST /api/rag-query`. It needs no paid session, so it is the path
most exposed to automated abuse. Other `rag-query` focus modes need a paid session and are not limited by this change.

## Two limits, checked on every request

| Limit | Applies to | Default | Why |
|---|---|---|---|
| Per account | Requests with a verified Firebase identity | 30 per 15 minutes | Stops one signed-in account from running the model in a loop. It does not punish a household that shares an IP. |
| Per IP | Every request, signed in or not | 60 per 15 minutes | Stops anonymous bursts. It is higher than the account limit because several parents can share one IP (a library, a shelter, a family router). |

A request is refused with `429` and a `Retry-After` header when either limit is used up. The IP is checked first, so an
account that is also over its limit is refused on the account check.

Limits are counted per Cloudflare isolate, as the other Pages routes are. They are a first line of defence against bursts,
not a global quota. A shared quota would need a Durable Object or D1 counter and is a separate decision.

## Configuration

Set these as Pages environment variables. A value that is not a whole number in its range is ignored and the default is used.
It never turns the limit off.

| Variable | Default | Range | Meaning |
|---|---|---|---|
| `OPA_COACH_RATE_LIMIT_ENABLED` | on | set to `false` to disable | Only the exact value `false` disables the limits. |
| `OPA_COACH_UID_LIMIT` | 30 | 1 to 10,000 | Requests per account per window. |
| `OPA_COACH_IP_LIMIT` | 60 | 1 to 100,000 | Requests per IP per window. |
| `OPA_COACH_WINDOW_MINUTES` | 15 | 1 to 1,440 | Length of the window for both limits. |

Not yet verified: whether a Pages environment change takes effect without a new deployment. Confirm this in the Cloudflare
dashboard before relying on a live change. Disabling the limits is a deliberate step and should be recorded in the release notes.

## Reuse

- Rate-limit counters: `functions/api/_rate-limit.ts` (`rateLimitRetryAfter`, `rateLimitSubject`, `rateLimitedResponse`).
- Account identity: `functions/api/_auth-check.ts` (`verifyFirebaseRequest`), the same check the paid routes use.
- The OPA path does not use paid-session or usage-ledger tables. It is free by design, so it has no entitlement to check.

## Input size caps (free path, approved)

Requests on the free `family-advocate` path are refused with `413 OPA_INPUT_TOO_LARGE` when they exceed any of these:

| Cap | Limit | Constant |
|---|---|---|
| Files per request | 20 | `OPA_MAX_FILES` |
| Characters per file | 200,000 | `OPA_MAX_FILE_CHARS` |
| Characters in total | 1,000,000 | `OPA_MAX_TOTAL_CHARS` |

Paid focus modes are not capped by these. Tests: `api/opa-coach-input-limits.test.ts`.

## Paid users are never throttled

A request with a **verified** paid session (the session row is found and bound to the verified Firebase account) skips both
limits. Paid access is never throttled by the OPA limits. Anything less than a verified paid session stays limited: a denied
or unavailable session lookup, a session header without a verified identity, and no session at all. A failed lookup
therefore cannot be used to skip the limits.

## Bypass checks (automated, `api/opa-coach-bypass.test.ts`)

| Attempt | Result |
|---|---|
| Spoof `X-Forwarded-For` or `X-Real-IP` to reset the IP budget | Blocked. The limiter keys on `cf-connecting-ip` only, which the Cloudflare edge sets. |
| Switch IP between calls to reset the per-account budget | Blocked. The account budget is keyed by uid, not IP. |
| Rotate many accounts from one IP | Blocked by the IP limit. |
| Send a forged or invalid token | Treated as anonymous. Counted against the IP only. |
| Firebase identity service unavailable | Falls back to the IP limit. Not unlimited. |
| Session header with no verified identity | Not entitlement. Stays limited. |
| Session denied, or session lookup unavailable | Stays limited. |
| Change `focus` casing or spacing to reach a different path | Goes to the paid path and gets 401 or 402. It does not reach the free response. |
| Verified paid user past both limits | Served. Not throttled. |
| Paid user on a shared IP with anonymous users exhausting it | Served. Not throttled. |

## Known gaps (not closed by tests)

1. **Per-isolate counters.** Each Cloudflare isolate has its own counters, so the limit is not global. Requests spread across
   many isolates or colos can exceed the documented numbers. This is the main residual risk. A shared counter (Durable Object
   or D1) would close it, and is a separate, approved change.
2. **No `cf-connecting-ip`.** Anonymous requests without that header share one bucket (`ip:unknown`). That is safe against
   spoofing but would throttle everyone together outside Cloudflare. Cloudflare sets the header in production.
3. **Multiple files on the free path.** The OPA path does not check case access for several files, as in Express. Retrieval
   still uses only the top six files, so model cost per request is bounded. File count and size are now capped (see
   "Input size caps"); the caps are per request, not a global quota.

## Behaviour to know

- A signed-in account and an anonymous request from the same IP both count against the IP limit.
- If Firebase verification is unavailable, the request is treated as anonymous and only the IP limit applies. It is not refused
  for that reason alone.
- These limits do not apply to `search-connectors` or the paid `rag-query` modes. `search-connectors` keeps its fixed
  20 per 15 minutes per IP limit (Express `aiCostLimiter`).

## Open items before enabling in production

1. Done: Chris approved the three default values and the input caps (2026-12-05).
2. Decide whether a shared (cross-isolate) counter is needed. The per-isolate counters can be exceeded when traffic is spread
   across many isolates.
3. Watch the first week of production refusals (`429` count from `/api/rag-query`) and adjust the defaults if legitimate
   parents are being refused.
