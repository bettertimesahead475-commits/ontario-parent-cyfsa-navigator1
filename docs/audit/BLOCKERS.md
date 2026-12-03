# Blocker register

Last updated: 2026-12-03. Each entry names the exact missing requirement and the work it blocks. Work not listed here is not blocked.

| ID | Missing requirement | Blocks | Owner / action |
|---|---|---|---|
| B-01 | Location or source of the standalone Python (FastAPI/SQLite) Phases 1–5 legal engine. Not present in any of the 329 remote branches. | Directive §3 (legal engine integration), its eight regression suites, and §9 legal verification tests | Chris: supply repo, branch or archive |
| B-02 | Cloudflare Pages read credential (API token with Pages read) to confirm the custom-domain binding and per-environment bindings for `cyfsanavigator.com` | Confirming production routing before Vercel shutdown (directive §1, §7) | Chris: create scoped token or export |
| B-03 | Confirmation of which Supabase project each Cloudflare environment points at (production `qboidsfpjuxeqtfotryj`, staging `nxfhvebzzobegubefcda`) | Any production-facing verification; the official-form registry status | Chris / sibling "Cloudflare hosting" thread |
| B-04 | Decision: whether the official-form registry migration (`create_navigator_official_form_registry.sql`) is applied to production | Live `GET /api/official-forms` (404 reported 2026-10-13). Production DB change. | Chris approval required; not applied by this thread |
| B-05 | Approval to merge PR #64 cherry-picks into `engineering/integration` and to open a Cloudflare staging deploy | Directive §8 priority (PR #64) can proceed on a branch; deployment to staging needs no approval, merge to main does | Chris (staging only: none needed; main: required) |
| B-06 | Base branch for PR #135 (`genspark/forensic-analyzer-recovery`) not inspected | Choosing whether #135 is ported or re-targeted | Next thread pass |
| B-07 | Verified legal citations: ontario.ca and CanLII are blocked from this sandbox | Directive §3 citation verification, PR #64 "verified citations" item | Needs an allowed fetch route or manual source feed |

## Resolved in this pass

- The Cloudflare migration branch `b1d5484` is not the most recent line: it is contained in `origin/engineering/integration`. Base new work there. (Not a blocker, recorded so no one restarts from the older branch.)
