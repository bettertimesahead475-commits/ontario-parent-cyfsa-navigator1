# Integration status 2026-12-05 (supersedes the earlier combined-tree numbers)

Combined tree: `claude/combined-integration-20261205` (head pushed from this session), built from `origin/engineering/integration` with #227–#243 and #245 (#238 excluded; this doc).

- Conflicts resolved: #237 (shared Supabase target; kept integration version), #239/#240/#241 generated fixture (kept integration version), #241 analytics (kept the D1 design from #240 and added #241's production-only gate: ANALYTICS_ENABLED=true, APP_ENVIRONMENT=production, host cyfsanavigator.com; test environment adjusted to the same gate), #242 route map and Vitest include list (additive), #243 import (both kept).
- `tsc --noEmit`: pass.
- Vitest full run: 1 failing test (AdminConsole storage assertion; #241 has not narrowed it), all others passing.
- #241 is based on an older #240 commit (Analytics Engine version). Its head reverts #240's D1 intake and UA filter. It needs a rebase onto #240's current head (analytics thread).

Staging isolation evidence from repo configs (not live Cloudflare; needs token to confirm):
- `wrangler.pages.jsonc` names the Pages project `cyfsa-navigator-git-staging`, which the directive says is attached to cyfsanavigator.com and www. Its queue producer binds to `cyfsa-staging-analyzer-jobs`.
- That staging queue is consumed by `cyfsa-staging-analyzer-queue-consumer` (staging Supabase nxfhvebzzobegubefcda).
- Implication: if the live domain is served by that Pages project, customer analyses run through the staging Supabase project. This must be verified before any further infrastructure change. Owner decision required on data location.
- Worker `cyfsa-analyzer-queue-consumer` (in `wrangler.staging-job-service.jsonc`) has no staging prefix, although it points at staging.
- Production consumer config points at PRODUCTION_SUPABASE_URL (qboidsfpjuxeqtfotryj) and consumes `cyfsa-analyzer-jobs`. That queue has no producer in the repo.

PR232 plan correction (section 18): `engineering/PR232_STAGING_PLAN.md` lists migrations 1–4 only. It does not list `create_legal_chatbot_tables.sql` (chatbot_sessions, chatbot_messages, chatbot_usage_metrics). The chatbot migration is self-contained (creates its tables before enabling RLS, no foreign keys to accounts or matters). It needs to be added to the plan as a separate, independent step.

Migration dependencies:
- `create_navigator_case_items.sql` (#243) references `accounts` and `navigator_matters`. Both are pending files on base, so order is accounts, matters, case items.
- `create_navigator_document_analysis_versions.sql` (#232) references `accounts`.
- `payments_trust_confirmation.sql` (#242) alters `payments` and adds columns not present in other pending payment files (no overlap found).
- No base migration defines accounts, matters, or payments. The applied set depends on objects that are not created in version control. Staging must be checked before any migration runs.
