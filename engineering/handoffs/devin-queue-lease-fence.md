# Queue lease-loss cancellation

Base: `f389057185baee3130a727df7532deb45a12706c` (`origin/engineering/integration`). No duplicate cancellation patch found on the fetched Worker branches. PR #221 changes lease length/expiry, and #224 batches checkpoint reads; neither cancels stale generation.

- The queue claim owns a cancellation signal. A heartbeat, progress write or persistence check that detects lost ownership cancels it; the queued pipeline hard deadline also cancels pending generation. New generation checks the signal both before metering and before dispatch; the Anthropic adapter checks it on each transport attempt and combines it with the per-attempt timeout.
- Queued progress and failure status stay in the token-guarded durable ledger. Report persistence checks and renews ownership before the write. A claim renews ownership before finalizing a new or recovered report. A rejected ownership check retries without writing terminal state or touching the reservation.
- No claim-cap, pricing, migration, or public API shape changes. Cancellation stops locally pending work, not provider work that was already accepted. It fences once the Worker detects lease loss, not at the instant another Worker claims it.

## Offline evidence

On base, the takeover test saw zero of four pending fetches abort and four extra stale-worker calls (A: 8, B: 4). With the fix, all four pending A calls aborted; A made no further calls, wrote no report and did not finalize or release. B made four calls, saved once, and finalized once. An uncontended run still made four calls without aborting; a separate test covers hard-deadline cancellation.

The queue, analyzer-handler, Anthropic adapter and isolated-staging targeted suites printed `Test Files  11 passed (11)` and `Tests  140 passed (140)`. Every new test uses synthetic data and asserts the global fetch guard was not reached.

The forensic lifecycle timing replay printed `Test Files  1 passed (1)` and `Tests  12 passed (12)`. Its timing fixtures account for the removed queue Storage write and the added ownership renewals.

Full Vitest on the branch printed `Test Files  6 failed | 482 passed | 26 skipped (514)` and `Tests  6823 passed | 656 skipped (7479)`. The base printed `Test Files  6 failed | 481 passed | 26 skipped (513)` and `Tests  6820 passed | 656 skipped (7476)`. The same six suites could not load on both because `@electric-sql/pglite` and `@pdf-lib/fontkit` were missing. The TypeScript check produced identical missing-module errors on both, also including `@playwright/test`.

The lockfile-exact offline install failed with `ENOTCACHED` for `ws@8.23.1`. Checks used Node 24.22.2 and the existing local dependency tree. No live runtime or paid-provider verification was performed. The report save and credit settlement remain separate from lease renewal; no atomic cross-store fence was added.
