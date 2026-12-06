# Production Completion Tracker

Owner directive of 2026-12-06. A status is DONE only when its acceptance check passed; evidence is listed.
The live site is Pages `cyfsa-navigator-git-staging`, deployment `4af3de7a`, commit `b1d5484`. The executor is `bff45e40`.

## Verified facts (2026-12-06)

- **Serving project.** cyfsanavigator.com and www are served by Pages project `cyfsa-navigator-git-staging`.
  - Both domains resolve to Cloudflare (172.64.80.1) and respond with `server: cloudflare`.
  - The zone has no Worker routes.
  - The live database is Supabase `nxfhvebzzobegubefcda`, from the Pages and executor environments.
- **The 28P01 "production SQL authentication failure" is a project mix-up.** It came from a Supabase MCP migration
  listing on a different project, `cyfsa-navigator live`, which the website does not use. Rotating credentials would
  change nothing.
- **HTTP 504s, from Cloudflare GraphQL analytics over 3 days.**
  - The two large spikes were vulnerability scanners. On 2026-12-04 from 14:00 UTC, FR clients probed `.env` and
    config files: 409 of 2,246 requests that hour. On 2026-12-06 at 16:50 UTC, NZ clients probed `*.php`: 84 in one
    minute.
  - Every 504 on real paths (`/`, `/pricing`, `/api/access-pricing`, `/api/analyzer-usage`) went to clients with no
    browser user agent: scripts, monitors and tests.
  - No 504 to a browser visitor was found.
  - Static pages are not routed to Functions (`_routes.json` includes only `/api/*`), so those 504s came from the
    Cloudflare edge, not application code.
  - Recommended (free): a WAF custom rule blocking `*.php` and dot-file probes.

## Checklist

| Area | Status | Evidence / blocker |
|---|---|---|
| Candidate #251 (`405bcfc`) quality | DONE (offline) | Typecheck clean; vitest 6,862 passed; browser e2e 19/19 (2026-12-06) |
| Combined integration (#246 merged) | DONE | `claude/combined-integration-20261205` at `4ea5681`; CI, SonarCloud and Devin review green |
| Lawyer Case Brief in the $149 package | DONE (code), PR #247 | Brief has no tier gate; listed in Pro pricing on the server and the pricing page |
| Analytics D1 (staging) | DONE | Schema applied to `cyfsa-analytics-staging`; bound as `CAMPAIGN_DB` to the staging Pages project; 0 rows recorded from staging (production-only gate holds) |
| Analytics in production | BLOCKED | Needs a production deploy of the candidate, plus D1 binding on the production Pages project and `ANALYTICS_ENABLED`/`APP_ENVIRONMENT` |
| Backups before migrations | BLOCKED | No Supabase credential available to this session (the service key exists only as a Cloudflare secret). Needs a Supabase access token |
| Case Workspace / FCA / chatbot tables in the live DB | UNVERIFIED | Live table existence is unknown; `rc-20261128-live-verify.sql` has not been run. Not released to production |
| Payment fulfillment (#253) | PARTIAL | Live: admin-verified approval issues one code (compare-and-set). Missing: automatic email (needs outbox migration F and an email provider credential, neither available); payment-check cron Worker not deployed |
| Workers Paid / cpu_ms | BLOCKED (owner billing) | No subscription on the account; activation needs the owner in the dashboard |
| R2 | BLOCKED (owner billing) | API code 10042 (not enabled) |
| Vercel removal | PARTIAL | No live dependency (DNS, routing, packages, webhooks, required checks). GitHub app uninstall needs the owner (GitHub does not allow it by token) |
| Real authenticated AI tests | BLOCKED | Needs an owner Firebase ID token or an isolated test account; no isolated staging Supabase exists |
