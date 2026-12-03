# RC 2026-11-28: analyzer repair, deployment and migration plan (for owner approval)

Incident: `req_1795899695912_wbtt59h9gu` (+ `-r1`). Record: `engineering/incidents/2026-11-28-forensic-retries-exhausted-wbtt59h9gu.md`.
Nothing below has been executed. Every step needs owner approval; each stops on a failed gate.

## What the release fixes (all in `release/rc-20261128`)

| Production defect (live executor `d030585d`, Pages `0cc59589`) | Fix in the RC | Evidence |
|---|---|---|
| Chronology hits 5,000 output tokens, retry times out | Chronology cap 8,000; compact limits (25 entries of at most 20 words); optional 2-part chronology | `api/forensic-compact-output.test.ts`; Stage 2 real runs 32.6 s and 34.0 s |
| Every redelivery reruns and repays all sections | Stage checkpoints in the private `analysis_jobs` bucket. `ANALYZER_JOB_CHECKPOINTS=on` needs **no migration** | `tests/devin/queue-checkpoints-claim-cap.test.ts`, `tests/devin/sectioned-resume.test.ts` |
| Jobs ran 7–8 times (`attempt_count` 7, 8, 8 on live) | Hard cap: claim 5+ fails the job `ANALYZER_RETRIES_EXHAUSTED` before any provider call (`ANALYZER_MAX_JOB_CLAIMS=4`) and releases the credit | same test file |
| `exceededCpu` kills at 50–535 ms reported CPU | SSE parser CPU fix, explicit `cpu_ms: 30000` (#205), lease heartbeat. Checkpoints and the cap bound the damage of any remaining kill | Cause not proven by Cloudflare; see the support case draft on `engineering/pr214-stage2` |
| Browser shows "processing" after a terminal failure | #215: re-read on `visibilitychange`/`pageshow`/`online`; one final read before `RECOVERY_TIMEOUT` | `src/utils/analysisJobPageResume.test.tsx`; mocked browser E2E on #215 |
| Cumulative spend per job not bounded across deliveries | Usage ledger (`ANALYZER_JOB_LEDGER=on`): max 3 deliveries, 30 min, USD 18 per Forensic job. **Needs the ledger migration** (optional step 2) | `tests/devin/queue-ledger-policy.test.ts`, `tests/devin/analysis-ledger-migration.pg.test.ts` (PostgreSQL 17) |

## Steps

| # | Action | Gate | Rollback |
|---|---|---|---|
| 0 | Owner approval. Claude's quality verdict on the Stage 2 configuration (needed only for step 3b) | — | — |
| 1 | Record `select max(version) from supabase_migrations.schema_migrations` (expect `20261127163309`). Logical backup per `engineering/runbooks/` (`supabase db dump`, then `--data-only`) | Dump files non-empty | Restore from dump (last resort) |
| 2 (optional) | Run `create_navigator_analysis_ledger.preflight.sql` (read-only). Apply `create_navigator_analysis_ledger.sql` with Supabase `apply_migration`. Re-run the preflight | Before: every blocking row ok. After: only `ledger_table_absent` and `ledger_functions_absent` fail | `rollback_navigator_analysis_ledger.sql`: drops only the ledger table and its 2 functions; `analyzer_jobs` is untouched (proven on PG 17) |
| 3a | Executor: `npx wrangler deploy --config wrangler.staging-job-service.jsonc` from the frozen RC commit. Vars: `ANALYZER_FORENSIC_OUTPUT=compact`, `ANALYZER_JOB_CHECKPOINTS=on`, `ANALYZER_MAX_JOB_CLAIMS=4`; add `ANALYZER_JOB_LEDGER=on` only if step 2 ran | Deploy accepts `limits.cpu_ms` (it is refused on the Workers Free plan, which would explain the kills). `wrangler deployments list` shows the new version | `npx wrangler rollback d030585d-e453-4865-9ff5-cf8b01c6a088 --config wrangler.staging-job-service.jsonc` |
| 3b (optional) | Stage 2 speed configuration on the executor: `ANALYZER_FORENSIC_REDFLAG_PARTS=2`, `ANALYZER_FORENSIC_CHRONOLOGY_PARTS=2`, `ANALYZER_FORENSIC_LIGHT_SECTIONS`, `FORENSIC_SECTION_CONCURRENCY=6` | Claude's quality verdict | Remove the vars and redeploy |
| 4 | Pages, per `engineering/RELEASE_CHECKLIST.md` steps 1 and 5–8: Claude merges the RC into `engineering/integration`, then into the production branch `migration/cloudflare-staging-20261029`; wait for an idle build queue; `POST /accounts/{acct}/pages/projects/cyfsa-navigator-git-staging/deployments` with that branch | Checklist smoke: `/api/health` 200, `/api/status` analyzerReady and forensicQueueReady true, CSP present | Roll back Pages to `0cc59589` (commit `82dfe65`) |
| 5 | One synthetic Quick and one synthetic Forensic job through the queue (owner-bypass; about USD 1–1.5 at the rate card) | Forensic completes; at most 1 claim; no `exceededCpu`; report reopens after refresh | Steps 4, 3a, 2 rollbacks in that order |

The queue relay (`fe359bd3`, batch 1, `max_retries` 5, concurrency 2, DLQ) is not redeployed. App rollback alone is safe: the ledger is
read only when `ANALYZER_JOB_LEDGER=on`, and checkpoints are plain storage objects.
