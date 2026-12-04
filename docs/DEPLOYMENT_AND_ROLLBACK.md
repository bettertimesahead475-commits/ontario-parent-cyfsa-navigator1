# Deployment and rollback

## Current state
- No deployment was made in this track.
- Production serves from Cloudflare Pages. Which branch and which Supabase project it uses is not yet verified (see `docs/audit/BLOCKERS.md`, B-02 and B-03).

## Before any production deploy (requires Chris's explicit approval)
1. Changes merged into `engineering/integration` via reviewed PRs, not directly into `main`.
2. `npx tsc --noEmit -p .` and the full `npx vitest run` pass on the exact commit.
3. Cloudflare staging deploy of that commit; smoke-test Fast Scan, Deep Scan and document upload with synthetic documents.
4. Confirm the production Pages environment variables (including `APP_ENVIRONMENT=production` once PR #227 is merged) and the Supabase project it binds to.
5. Confirm no DB migration is pending; migrations under `supabase/migrations_pending_approval/` are never applied through an MCP tool.

## Rollback
- Cloudflare Pages: roll back to the previous production deployment in the Pages dashboard (record its deployment ID before each deploy).
- Code: revert the merge commit on `engineering/integration` and redeploy staging. Do not force-push shared branches.
- Database: no rollback is defined here because no migration was applied in this track.

## Vercel
- Do not deploy to Vercel. Do not disconnect Vercel until each cron or environment reference in `vercel.json` has a verified Cloudflare replacement.
