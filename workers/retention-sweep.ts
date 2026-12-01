/**
 * Cron-only Worker for the case-document retention sweep. It has no HTTP surface.
 * Logs contain counts only, never document names, content or identifiers.
 */
import { runRetentionSweep } from '../functions/api/_case-retention';
import { supabaseObjectStore } from '../functions/api/_case-documents';
import type { CaseEnv } from '../functions/api/_parent-cases';

export default {
  async scheduled(_controller: unknown, env: CaseEnv, ctx: { waitUntil(p: Promise<unknown>): void }) {
    const run = runRetentionSweep(env, { fetcher: fetch, store: supabaseObjectStore(env, fetch) })
      .then(result => console.log(JSON.stringify({ event: 'case_retention_sweep', ...result })))
      .catch(() => console.log(JSON.stringify({ event: 'case_retention_sweep', error: 'sweep-unavailable' })));
    ctx.waitUntil(run);
  },
};
