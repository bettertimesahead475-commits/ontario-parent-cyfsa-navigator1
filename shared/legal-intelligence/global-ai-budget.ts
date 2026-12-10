/**
 * One platform-wide daily ceiling for AI calls, across every lane (analysis, OCR, transcription, legal chat, case
 * assessment). Pure: the caller supplies the counter. Fail-closed by default.
 *
 * Order: emergency stop first (no counter touched); then the global daily ceiling, consumed per call.
 * A counter that is unavailable or throws refuses. A malformed configured ceiling is treated as 0 (refuse).
 *
 * This module is NOT wired into the paid-analysis path. That path is deliberately fail-open on an unavailable counter
 * (functions/api/analyze.ts, "Paid work is served first"). Changing it is an owner decision.
 */
import { parseBudgetLimit, utcDay, type CapCounter, type CapOutcome } from './chat-budget';

export const GLOBAL_AI_DEFAULT_DAILY_CALLS = 1000;

export interface GlobalAiBudgetEnv {
  AI_EMERGENCY_STOP?: string;
  AI_GLOBAL_DAILY_CALLS?: string;
}

export type GlobalAiRefusal = 'emergency_stop' | 'global_limit' | 'counter_unavailable';
export type GlobalAiDecision = { allowed: true } | { allowed: false; reason: GlobalAiRefusal };

export async function authorizeGlobalAiCall(input: { env: GlobalAiBudgetEnv; counter: CapCounter; now?: Date }): Promise<GlobalAiDecision> {
  if (input.env.AI_EMERGENCY_STOP === 'true') return { allowed: false, reason: 'emergency_stop' };
  const limit = parseBudgetLimit(input.env.AI_GLOBAL_DAILY_CALLS, GLOBAL_AI_DEFAULT_DAILY_CALLS);
  if (limit <= 0) return { allowed: false, reason: 'global_limit' };
  let outcome: CapOutcome;
  try {
    outcome = await input.counter(`aig:${utcDay(input.now ?? new Date())}`, limit);
  } catch {
    return { allowed: false, reason: 'counter_unavailable' };
  }
  if (outcome === 'limit') return { allowed: false, reason: 'global_limit' };
  if (outcome !== 'ok') return { allowed: false, reason: 'counter_unavailable' };
  return { allowed: true };
}

export class GlobalAiBudgetError extends Error {
  constructor(readonly reason: GlobalAiRefusal) {
    super('GLOBAL_AI_BUDGET_REFUSED');
    this.name = 'GlobalAiBudgetError';
  }
}

/** Runs one AI call only after it is authorized. A refusal throws before `run` is invoked. */
export async function withGlobalAiBudget<T>(authorize: () => Promise<GlobalAiDecision>, run: () => Promise<T>): Promise<T> {
  const decision = await authorize();
  if (decision.allowed === false) throw new GlobalAiBudgetError(decision.reason);
  return run();
}
