# Test results

Only results from runs in this track are listed. Nothing here is a claim about other branches.

## 2026-12-03, branch `claude/recover-pr64-134-135` at `2ac2076`
- `npx tsc --noEmit -p .`: exit 0, no output.
- `npx vitest run` on `api/analyzerEndToEnd.test.ts`, `api/services/analyzerErrors.providerFailure.test.ts`, `api/services/analyzerDueDateParsing.test.ts`: 3 files, 60 tests passed.
- Not run: full suite (`npx vitest run`), browser end-to-end, Cloudflare staging smoke test, Supabase checks.

## 2026-12-03, audit branch
- No code changed; no tests run. Audit verification is listed in `docs/audit/2026-12-03-repo-audit.md` section 8.

## CI on PR #229 at `2ac2076`
- SonarQube quality gate: not reported as failing on this head at the time of checking. Check runs `test`, `browser`, `verify` were still in progress.
- Vercel statuses: failing with "Account is blocked." Not a code failure; see PR comment. Legacy platform.
