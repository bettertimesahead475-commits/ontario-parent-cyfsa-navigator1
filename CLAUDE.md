# CYFSA Navigator — agent instructions

- Engineering control documents live in `engineering/`. After any restart, read `engineering/SESSION_HANDOFF.md` first.
- Ownership: `engineering/FILE_OWNERSHIP.md`. API contracts: `engineering/API_CONTRACTS.md`.
- Environment (all agents and CI): Node 22 (`.nvmrc`; `engines.node >=22`), install with `npm ci --ignore-scripts`
  (lockfile-exact, no lifecycle scripts). Tests: `npx vitest run`; on Node 25+ add
  `NODE_OPTIONS=--no-experimental-webstorage` (Node's built-in localStorage breaks jsdom). Types: `npx tsc --noEmit -p .`.
  Vitest includes `api/**`, `src/**` (`.test.ts`/`.test.tsx`), `eval/**`, `tests/devin/**`, `tests/cloudflare-pages-api.test.ts`.
- Production (cyfsanavigator.com) is promoted manually from `engineering/integration` only; see `engineering/RELEASE_CHECKLIST.md`.
- Never expose credentials or customer data; synthetic documents only; no paid resources or inference beyond the
  budget in `engineering/TEST_REGISTER.md`; never modify real customer balances; preserve the site's visual design.

## Autonomous engineering loop

- Work from `engineering/TASK_REGISTER.md`: pick the highest-priority `todo` row you own. Record every defect with its
  evidence before changing code.
- Loop: identify defect → establish root cause from evidence → implement → run tests and `tsc` → independent review →
  resolve findings → regression check → commit verified change → next row.
- Completion gate: `.claude/settings.json` runs `scripts/stop-gate.mjs` on Stop. It blocks while a P0 row is open (not
  `done` or `blocked` with evidence) or while tracked production-code files have uncommitted changes. Do not work around it.
- A row blocked by something only the owner or an external system can provide is set to `blocked` with the evidence and the
  exact input needed. Continue other work; do not stop the session for it.
- Never change the register by `git checkout` or stash: edit the row, or ask. Use a branch per recovery track.
- Not authorized without separate owner approval: production deployment, live database migrations, destructive
  operations, paid provider calls, pricing or entitlement changes, and feature expansion.
- Basic Quick Review stays protected: no change to its path, limit or reservation without an explicit task.

## Permanent infrastructure directive (2026-11-26)

- CYFSA Navigator (https://cyfsanavigator.com) is the only authorized production application. Never modify or deploy Navigator One.
- Work autonomously on development branches and Cloudflare staging: coding, testing, pull requests.
- Never merge into `main`, deploy to production, or apply production database migrations without the owner's explicit approval.
- Preserve the Supabase and Firebase integrations, analyzer behaviour, access controls, AI provider integrations and payment logic.
- Verify current production routing before disconnecting any legacy infrastructure, so service is not interrupted.
- Cloudflare is the designated production and staging infrastructure. Production domain: https://cyfsanavigator.com.
  Cloudflare Pages project: `cyfsa-navigator-git-staging`.
- Vercel is obsolete and is NOT an authorized deployment platform. Do not repair, reactivate, fund, configure or deploy
  anything through Vercel. Do not use the Vercel MCP tools to change anything.
- Legacy Vercel integrations (`vercel.json` crons, Vercel environment references, `api/index.ts`) may be disconnected
  only after verifying that nothing depends on them. Verification must show each job has a Cloudflare replacement.
- Preserve all Cloudflare Pages, Workers, Queues, environment bindings, secrets, domains and legitimate CI protections.
- Preserve the Supabase and Firebase integrations.
- Do not change production hosting or deploy unapproved application changes. Continue authorized work only within the
  Cloudflare architecture.

## MCP connections (audited 2026-12-01)

Use the read-only tools by default. Reuse the connections below; do not add duplicate or paid integrations.

| Connection | Status (checked 2026-12-01) | Allowed use | Not allowed |
|---|---|---|---|
| GitHub via `gh` CLI (account `bettertimesahead475-commits`) | Working | Pull requests, issues, pushes to the recovery branch | Merging, promotion, auto-merge without an owner request |
| Supabase MCP (`mcp__1f3caad2…`) | Working. `list_projects` and staging `list_migrations` succeeded. Production `list_migrations` failed with a password authentication error (28P01) | `list_projects`, `get_project`, `list_migrations`, `query_logs`, `search_docs` | `apply_migration`, any write through `execute_sql`, `deploy_edge_function`, branch merge/reset/rebase, pause/restore, create/delete project |
| Cloudflare MCP (`mcp__97c0b676…`) | Working. `workers_list` and documentation search succeeded | `workers_list`, `workers_get_worker`, read-only `d1`/`kv`/`r2` list and get, `search_cloudflare_documentation` | Any create, edit, delete, deploy or database write |
| Built-in browser (`mcp__Claude_Browser__*`) | Available | End-to-end checks against localhost or staging with synthetic data only | Real credentials, real customer data |
| Claude in Chrome (`mcp__claude-in-chrome__*`) | Available, deferred | Only when the owner asks for their own Chrome | Anything with the owner's sign-ins without consent |
| Vercel MCP (`mcp__f4252466…`) | Connected but obsolete | None (Permanent infrastructure directive) | Any change, deploy, or configuration |
| Firebase | No MCP server and no CLI installed | Server-side ID token checks in `functions/api/_auth-check.ts` | Installing admin tooling without approval |
| Other plugin connectors (Notion, Slack, Linear, Asana, Atlassian, Figma, Datadog, PagerDuty and similar) | Need OAuth, not authorized | None | Any use without the owner's authorization |
| `plugin:data:definite` | Endpoint not found | None | None |

Rules for every session:

- **Production database:** the Supabase project named `cyfsa-navigator live` (`qboidsfpjuxeqtfotryj`) and the staging-named
  project `cyfsa-navigator-staging` (`nxfhvebzzobegubefcda`) both hold data. The repo notes assume the staging-named
  project is the production database, which is not yet confirmed. Treat both as production until the owner confirms.
- Migrations under `supabase/migrations_pending_approval/` are never applied through an MCP tool. Applying one needs
  a verified backup and the owner's approval.
- Never place credentials, customer documents or connector tokens in a file, a commit, a URL or a log.
