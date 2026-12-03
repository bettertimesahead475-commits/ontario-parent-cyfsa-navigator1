# Incident: Forensic job failed after 6 runs; browser kept showing "processing" (2026-11-28)

Investigator: Devin (production reliability). Read-only: Supabase `nxfhvebzzobegubefcda` SQL in read-only mode and logs,
Cloudflare API GETs and Workers observability queries. No deploy, DB write, migration, queue action or provider call.

## Identity
- Job `req_1795899695912_wbtt59h9gu`, mode `full`, `owner_bypass=true`, no session, no reservation (no credit involved).
- Retry `req_1795899695912_wbtt59h9gu-r1` created 2026-11-29 16:59:36 UTC (owner Retry, `nextAttemptId`).

## Verified timeline (UTC, 2026-11-28). Sources: Supabase edge logs (E), executor/relay Workers logs (W)
| Time | Event |
|---|---|
| 21:01:38 | E: `analyzer_create_job`, input object written; 21:01:39 claim #1 |
| 21:01:41 | W: sections thresholds, guidance, redFlags start in parallel |
| 21:04:00 | W: `ANALYZER_SECTION_RETRY chronology reason=max_tokens outputTokens=5000` |
| 21:04:36 | W: chronology retry fails: `provider deadline of 35921 ms exceeded`; run ends `ok` 176.7 s wall, 920 ms CPU; E: job set `queued` (retryable) |
| 21:04:56 | claim #2: all sections rerun from zero (no checkpoints in deployed executor) |
| 21:07:01 | E: **last browser status read** (`analyzer_get_job` every ~2 s until here) |
| 21:07:15–21:07:52 | W: same chronology max_tokens then provider-deadline failure (174.6 s); job requeued |
| 21:08:33 | claim #3; 21:09:16 W: `exceededCpu` (wall 43.5 s, CPU reported 289 ms); relay logs `[STAGING_ANALYZER_RPC_RETRY]` |
| 21:09:47, 21:12:27 | deliveries find the dead run's lease still held (no heartbeat in deployed code) and back off |
| 21:16:28 | claim #4; 21:16:52 `exceededCpu` (wall 23.7 s, CPU 148 ms); message moves to DLQ (Queue max_retries 5) |
| 21:20:35 | DLQ: `analyzer_requeue_from_dlq` (attempt_count 4 < 6) + `queue_send` |
| 21:20:40 | claim #5; 21:20:48 `exceededCpu` (wall 8.7 s, CPU 50 ms) |
| 21:26:01 | claim #6; 21:26:32 `exceededCpu` (wall 31.6 s, CPU 197 ms); 21:27:04 back to DLQ |
| 21:30:08 | DLQ: lease expired, attempt_count 6 → `analyzer_fail_dead_letter` → `failed / ANALYZER_RETRIES_EXHAUSTED` |
| after 21:30:08 | E: no status read for this job (browser never asked after 21:07:01) |

The `-r1` retry (2026-11-29) repeats the pattern: run 1 (16:59:38–17:02:35) and run 2 (17:02:55–17:05:51) both end with
chronology `max_tokens` (5000) then `provider deadline of 38054 / 29540 ms exceeded`; run 3 was killed with `exceededCpu`
at 17:08:04 (wall 92.6 s, CPU reported 535 ms). The relay's next delivery at 17:08:35 found the dead run's lease still held.

## Production topology (verified read-only, 2026-11-29)
| Component | Live value |
|---|---|
| Pages `cyfsa-navigator-git-staging` production | deployment `0cc59589`, commit `82dfe65`, branch `migration/cloudflare-staging-20261029`; producer `ANALYZER_JOBS_QUEUE -> cyfsa-staging-analyzer-jobs`; DB `nxfhvebzzobegubefcda` |
| Relay Worker `cyfsa-staging-analyzer-queue-consumer` | consumes `cyfsa-staging-analyzer-jobs` (batch 1, max_retries 5, retry_delay 20 s, max_concurrency 2, DLQ `cyfsa-staging-analyzer-dead-letter`) and the DLQ (max_retries 5, retry_delay 60 s, concurrency 1) |
| Executor Worker `cyfsa-analyzer-queue-consumer` | version `d030585d` (2026-11-25 23:19 UTC = repo `e5875a5`/`be46ad7`, per `3ad1c8c` docs); `FORENSIC_ANALYSIS_BUDGET_MS=180000`; **no `limits.cpu_ms` on the deployed version**; observability on |
| Production-named queue `cyfsa-analyzer-jobs` | no consumer (not in use) |
| Cloudflare authority | Yes: the custom domain is served by the Pages project above. Vercel is not involved |

## Root causes
1. **Chronology section cannot finish inside the deployed executor's budget (verified, every run).** On all 4 runs that
   reached it (2 on the original job, 2 on `-r1`), chronology hit the 5000-token output cap after ~55 s. The retry then
   got only the ~30–38 s left of the 180 s budget and timed out at the provider. The executor treats this as a retryable
   job failure and requeues the whole job.
2. **Redeliveries restart from zero and pay again (verified).** Deployed `d030585d` has no stage checkpoints, so every
   run re-calls thresholds, guidance, redFlags, timeline, overview and verification. The original job paid for 2 full
   runs and 4 partial ones. Exact token cost is not in the logs.
3. **CPU-limit kills on later runs (event verified, cause not proven).** Runs 3–6 of the original job, run 3 of `-r1`
   and 45 events since 2026-11-26 are `exceededCpu`, with reported CPU of 50–535 ms per invocation. The deployed version
   has neither the explicit `cpu_ms: 30000` nor the SSE parser CPU fix: both came in `1049d2d` / PR #205 on 2026-11-27,
   after `d030585d`. The account plan could not be read (`/subscriptions` returned 403), so the enforced limit is unknown.
4. **Browser did not show the failure (proven in part).** No status read reached the database after 21:07:01. That is
   23 minutes before the failure and the whole night after it. So the page was not running its poll loop: tab frozen,
   device asleep or page closed. Which one is **not verified**: Pages Functions logs are not retained, and the client
   sends no telemetry. `82dfe65` and the RC both had two defects that let a resumed page stay wrong:
   - the poll loop does not re-read on `visibilitychange`, `pageshow` or `online`;
   - once the 30-minute window has passed (which always happens across a night), it throws `RECOVERY_TIMEOUT`
     without reading the server again. So a terminal `failed` is never shown.

## Retry creation, duplicate charges, orphans (verified)
- `-r1` was created by the owner's Retry, through `nextAttemptId` on `POST /api/analyze`. It was not created automatically.
- All 13 rows in `analyzer_jobs` are `owner_bypass=true`, with no `reservation_id` and no `session_id`. No customer
  credit was reserved, charged or left unresolved by the analyzer. No database table holds reservations: they go
  through `free_*` / `paid_*` RPCs and Storage markers, which were not audited object by object.
- No orphaned or expired-lease rows, except the `-r1` run currently in progress.
- Attempts are bounded. Queue: 5 primary retries, then DLQ. `analyzer_requeue_from_dlq` stops requeueing at
  `attempt_count >= 6` and `analyzer_fail_dead_letter` fails the job. The original job used 6 claims over 28.5 min.

## Migration readiness (verified read-only)
- Live migrations end at `20261127163309`. The RC's per-job ledger and checkpoints
  (`ANALYZER_JOB_LEDGER=on`) need `analyzer_job_ledger_read` / `analyzer_job_ledger_write`. Those are only in
  `supabase/migrations_pending_approval/create_navigator_analysis_ledger.sql` and are **not live**.
  So the RC must keep the ledger flag off until that migration is approved and applied. With the flag off, root cause 2
  remains: redeliveries rerun every section.

## Corrections
- Branch fix (this incident's PR): `pollAnalysisJob` re-reads at once on `visibilitychange` (visible), `pageshow` and
  `online`. It also makes one final read after the wait window before returning `RECOVERY_TIMEOUT`. Regression test:
  `src/utils/analysisJobPageResume.test.tsx`.
- Owner decisions (not done): deploy the RC executor, which adds the cpu_ms limit, the SSE CPU fix, the lease heartbeat
  and `ANALYZER_FORENSIC_OUTPUT=compact`. Apply the ledger migration so checkpoints stop paid reruns. Stop the running
  `-r1` job, which would be a live write.
- Unverified until a paid run is authorized: whether `compact` output keeps chronology under 5000 tokens for this document.
