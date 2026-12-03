# Architecture (as found on engineering/integration, 2026-12-03)

Verified by reading the repository. Not verified against live hosting.

## Runtime
- Frontend: React + Vite + TypeScript (`src/`). Document analyzer UI in `src/components/DocumentAnalyzerTab.tsx`.
- API on Cloudflare Pages Functions: `functions/api/**` (74 modules). Catch-all route `functions/api/[[path]].ts`.
- Queue consumers and job services: wrangler configs at repo root (`wrangler.*.jsonc`), seven in total.
- Node-side API used by tests and legacy paths: `api/**` (Express-era modules, e.g. `api/_server.ts`).

## Data and identity
- Auth: Firebase (ID-token checks in `functions/api/_auth-check.ts`).
- Database: Supabase Postgres, migrations under `supabase/migrations/`. Pending migrations sit in `supabase/migrations_pending_approval/` and are never applied without approval.
- Documents and reports: private Supabase Storage bucket; reports fetched only after owner UID check.

## Analyzer
- Fast Scan (Quick Review): synchronous or queued first pass.
- Deep Scan (Forensic): durable job in `functions/api/_durable-analysis-jobs.ts` with checkpoints (`_job-checkpoints.ts`), budgets (`_job-budget-generate.ts`) and a queued-job expiry (`_queued-job-expiry.ts`, PR #221 lineage).
- The UI switches between Quick and Deep reports through `activeReportMode`.

## Legal intelligence
- TypeScript: `api/services/legalCorpus*.ts` (versioned corpus, ingestion, validation, deterministic retrieval), `legalAuthority.ts`, `legalSources.ts`, `matterLegal*.ts`.
- Architecture notes: `MASTER_LEGAL_INTELLIGENCE_ARCHITECTURE.md`, `STAGE_6_*`.
- The Python FastAPI/SQLite prototype is not in this repository (blocker B-01).

## Official court forms
- Registry and routes: `api/officialFormRoutes.ts`, `api/services/officialFormRegistry.ts`.
- Field maps: `api/services/form*SemanticFieldMap.ts`. DOCX population and export gates: `docxFormPopulator.ts`, `officialFormExport.ts`, `officialCourtFormExportPreflight.ts`.

## Branch lineage
- `main` (Vercel-era) → `engineering/integration` (875 commits ahead, includes Cloudflare migration `b1d5484`).
