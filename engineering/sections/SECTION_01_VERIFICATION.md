## Section 01: QA and production verification (2026-12-09)

**Code**
- PR #269 merged as `f3890571`. Head was `4b1a518c`, which is `b7b7781` plus the 3 fixes below. The merge tree is identical to the QA-tested tree.
- Fixes added in `4b1a518c`:
  1. The mobile menu closed on any `resize` event. Mobile browsers fire height-only resizes when the address bar collapses during scrolling, so the drawer closed mid-scroll. Menus now reset only on width changes (rotation, breakpoint). New e2e regression test.
  2. Isolated QA build blocker: with `VITE_STAGING_FIREBASE_CONFIG` set, `scripts/prerender.mjs` threw "requires the isolated staging origin" and failed the build. This would have been the next blocker in `section-01-isolated-qa.yml` after the credentials.
     - During prerender (no origin), the validated e2e config is now used.
     - Browser origins keep the strict staging-host check.
     - A production origin still rejects the test config (unit tests).
  3. Settlement sentinel tests compared an expiry computed from the fixed test clock with the wall clock, and started failing on 2026-12-09. Test-only fix.

**Gates (local, `4b1a518c`)**
- `npm run lint` and tsc pass.
- vitest: 6,872 passed, 0 failed.
- Playwright: 25/25.
- PR CI: test, browser and verify ×2 pass; SonarCloud pass. Vercel checks fail with "Account is blocked" (Vercel is decommissioned).

**Isolated QA** (`cyfsa-navigator-staging`, deployment `7c6543dd`, built from `4b1a518c` with the e2e Firebase config)
- Bindings verified:
  - QA Supabase `ebdnxzcvcyogjaiqydkt`, `FIREBASE_PROJECT_ID=cyfsa-navigator-e2e-20261108`, `ANALYZER_ENABLED=false`.
  - Queue `cyfsa-isolated-staging-analyzer-jobs` is consumed only by `cyfsa-isolated-staging-analyzer-consumer`.
  - Note: the `ANALYZER_PROVIDER_EXECUTOR` service binding points at the production executor `cyfsa-analyzer-queue-consumer`. It is reachable only through `/api/admin/analyzer-provider-check`, which is gated to the staging host, the e2e project, `ANALYZER_ENABLED=false` and allowlisted UIDs.
- Hosted acceptance: 14/14.
  - The 6 navigation e2e tests, run against the hosted site.
  - All 20 navigation destinations at 1280 px and 375 px: no page errors, no horizontal overflow.
  - Approved tagline and footer.
  - Signed-out gate on `/document-analyzer`, `/templates`, `/case-workspace` and `/signup`.
  - Hosted sign-in reaches the e2e Identity Toolkit project and rejects an unknown synthetic login (`INVALID_LOGIN_CREDENTIALS`).
- Afterwards, QA was restored to its previous deployment `db17cf54`.

**Production** (`cyfsa-navigator-git-staging`, deployment `75916d14-ebb8-45ea-a34a-87fa6143ba63`, commit `f3890571`)
- `/` and `/pricing` return 200; `/api/health` and `/api/status` return 200; CSP present.
- `/api/admin/session` and `/api/workspace/cases` return 401.
- The same 9 navigation and route acceptance tests pass on cyfsanavigator.com.
- `/signup` shows the production sign-in, not the staging form.
- The production bundle contains no reference to the e2e Firebase project.
- No database, secret, Worker or Navigator One changes.
- Rollback: Pages deployment `f889b827` (commit `fa8264f`).

**Still open for the GitHub QA workflow:** the `cloudflare-staging` environment still lacks `CLOUDFLARE_API_TOKEN` and `VITE_STAGING_FIREBASE_CONFIG`. The current gh token is fine-grained without Secrets/Variables permission (HTTP 403 on read and write), so I deployed QA with wrangler after running the same gates locally. `qa/section-01-staging` also needs the `firebaseConfig` fix from `main` before its prerender step can pass.

Independent acceptance is still pending, so this issue stays open.
