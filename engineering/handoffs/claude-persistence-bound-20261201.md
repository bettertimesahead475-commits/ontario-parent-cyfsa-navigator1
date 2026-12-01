# Handoff: bounded polling for saved-report persistence failures (2026-12-01)

Branch: `fix/analysis-report-persistence-bound` (base `b75a4e5`, production `b1d5484`). Commit `e93712e`.
Deploy owner: the Claude CLI session with production authority. This session has not deployed anything.

## What changed (client only)

- `src/utils/api.ts`: `pollAnalysisJob` counts consecutive `ANALYSIS_PERSISTENCE_FAILED` answers and stops
  after `persistenceFailureLimit` (default 8) with a retryable error. The counter resets on any successful read.
  Before this, a completed job whose saved report could not be loaded kept the browser polling until the
  whole wait window (30 minutes) passed, which the user sees as an indefinite spinner.
- `src/utils/analysisJobPersistenceBound.test.tsx`: regression test. It failed before the change (the poller
  polled for the full window) and passes after it.

Not changed: the server contract, the status route (`functions/api/analyze/job/[jobId].ts`), the ownership
checks, the report loader, the executor, migrations, and spending limits. No paid runs were made.

## Verification (local)

- Full suite: 395 files passed, 25 skipped (pre-existing); 5,772 tests passed, 655 skipped, 0 failed.
- `tsc --noEmit` is clean.

## Not yet proven (the deploying session must check these)

This change bounds the spinner. It does not explain why the saved report for job
`req_1796086649237_7cbv7hudc66` failed to load. Facts established so far:

- `analyzer_jobs`: `completed`, 100%, `completed_at` 01:03:11 UTC, `owner_bypass = true`, `owner_uid` present (28 chars).
- Storage object `analysis_jobs/req_1796086649237_7cbv7hudc66.json`: exists, 155,472 bytes, written 01:03:10 UTC.
- The queue path sets the stored `uid` from `trustedJob.owner_uid`, so the stored owner matches the job owner.
  The UID-mismatch theory is therefore unlikely for queue-run jobs.

Check on the live Pages build and executor (`cyfsa-analyzer-queue-consumer`, version `bff45e40`):
1. Pages Function logs for `GET /api/analyze/job/req_1796086649237_7cbv7hudc66`: look for `JOB_STATUS_UNAVAILABLE`,
   `JOB_STATUS_TIMING` with status 503, `PERSISTED_REPORT_OWNER_MISMATCH`, and `ANALYSIS_PERSISTENCE_FAILED`.
2. Whether `loadPersistedReport` returns a report through the `authenticated` storage read path for that job.
3. In the browser, open the existing completed report and record the status-endpoint response code and body.

## Verify after deploy (no paid analysis)

- Open the existing completed report for the job above. It should display.
- If the status endpoint still returns 503, the browser should now show the "saved report could not be loaded"
  message within a few minutes, not spin indefinitely.
- Rollback: Pages `0cc59589` (commit `82dfe65`); executor rollback as listed in `HANDOFF.md`.
