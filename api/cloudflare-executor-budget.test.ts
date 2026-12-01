import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// The executor Worker that consumes the production analysis queue runs with these budgets (wrangler config vars).
// Production evidence (analyzer_jobs, 2026-11-24 to 2026-12-01): Forensic attempts were cut off by the 180 s budget
// (a deadline failure is retryable, so each delivery restarted the whole run and the job exhausted its retries after
// 6 to 8 attempts). Single-attempt successes took up to 171 s. The budget must cover a full run with margin.
const config = readFileSync(resolve(__dirname, '..', 'wrangler.staging-job-service.jsonc'), 'utf8');
const value = (name: string) => {
  const m = new RegExp(`"${name}"\\s*:\\s*"(\\d+)"`).exec(config);
  return m ? Number(m[1]) : null;
};

describe('executor analysis budgets', () => {
  it('Forensic budget covers a full run with margin and stays inside the handler clamp (10 s to 300 s)', () => {
    const forensic = value('FORENSIC_ANALYSIS_BUDGET_MS');
    expect(forensic).not.toBeNull();
    expect(forensic!).toBeGreaterThanOrEqual(240_000);
    expect(forensic!).toBeLessThanOrEqual(300_000);
  });

  it('Quick budget is unchanged (Basic Quick Review stays protected)', () => {
    expect(value('QUICK_ANALYSIS_BUDGET_MS')).toBe(100_000);
  });
});
