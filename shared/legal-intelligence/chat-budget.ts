/**
 * Fail-closed budget controls for paid model calls made by the legal assistant. Pure: no network, no storage.
 * The caller supplies a counter (for example the existing take-cap-unit credit path), so this module can be tested
 * without any provider or database.
 *
 * Order of checks for one model call, first refusal wins:
 *   1. Emergency stop (LEGAL_CHAT_EMERGENCY_STOP === "true"): refuse everything. No counter is touched.
 *   2. Per-account daily calls (LEGAL_CHAT_USER_DAILY_CALLS). Its unit is consumed here.
 *   3. Platform-wide daily calls (LEGAL_CHAT_GLOBAL_DAILY_CALLS). Its unit is consumed here.
 *   A unit consumed at step 2 is not returned if step 3 refuses. That is the conservative choice.
 *
 * Fail-closed rules:
 *   - A counter that is unreadable or unavailable refuses the call. Nothing is sent to the provider.
 *   - A configured cap that is not a non-negative whole number is treated as 0, which refuses. Only an unset or
 *     empty value uses the default.
 *   - A refusal never fails the chat turn: the model guard throws, and the chat service drops the optional narrative.
 */
import type { LegalModel, LegalModelRequest, LegalModelResult } from './llm-port';

export const LEGAL_CHAT_BUDGET_DEFAULTS = {
  LEGAL_CHAT_USER_DAILY_CALLS: 10,
  LEGAL_CHAT_GLOBAL_DAILY_CALLS: 500,
} as const;

export interface LegalChatBudgetEnv {
  LEGAL_CHAT_EMERGENCY_STOP?: string;
  LEGAL_CHAT_USER_DAILY_CALLS?: string;
  LEGAL_CHAT_GLOBAL_DAILY_CALLS?: string;
}

export type CapOutcome = 'ok' | 'limit' | 'unavailable';

/** Takes one unit of a named daily counter. `limit` 0 means refuse. Must never throw; return 'unavailable' instead. */
export type CapCounter = (key: string, limit: number) => Promise<CapOutcome>;

export type BudgetRefusal = 'emergency_stop' | 'user_limit' | 'global_limit' | 'counter_unavailable';
export type BudgetDecision = { allowed: true } | { allowed: false; reason: BudgetRefusal };

/** Parses a configured cap. Unset or empty uses the default; anything malformed becomes 0 (refuse). */
export function parseBudgetLimit(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 && raw.trim() === String(n) ? n : 0;
}

export function utcDay(now: Date): string {
  return now.toISOString().slice(0, 10).replace(/-/g, '');
}

/** Decides whether one model call may be sent. Consumes units only when the call is allowed up to that point. */
export async function authorizeLegalModelCall(input: {
  env: LegalChatBudgetEnv;
  uid: string;
  counter: CapCounter;
  now?: Date;
}): Promise<BudgetDecision> {
  if (input.env.LEGAL_CHAT_EMERGENCY_STOP === 'true') return { allowed: false, reason: 'emergency_stop' };
  const day = utcDay(input.now ?? new Date());
  const userLimit = parseBudgetLimit(input.env.LEGAL_CHAT_USER_DAILY_CALLS, LEGAL_CHAT_BUDGET_DEFAULTS.LEGAL_CHAT_USER_DAILY_CALLS);
  const globalLimit = parseBudgetLimit(input.env.LEGAL_CHAT_GLOBAL_DAILY_CALLS, LEGAL_CHAT_BUDGET_DEFAULTS.LEGAL_CHAT_GLOBAL_DAILY_CALLS);

  const user = await safeTake(input.counter, `lcu:${input.uid}:${day}`, userLimit);
  if (user === 'limit') return { allowed: false, reason: 'user_limit' };
  if (user !== 'ok') return { allowed: false, reason: 'counter_unavailable' };

  const global = await safeTake(input.counter, `lcg:${day}`, globalLimit);
  if (global === 'limit') return { allowed: false, reason: 'global_limit' };
  if (global !== 'ok') return { allowed: false, reason: 'counter_unavailable' };
  return { allowed: true };
}

async function safeTake(counter: CapCounter, key: string, limit: number): Promise<CapOutcome> {
  if (limit <= 0) return 'limit';
  try {
    const outcome = await counter(key, limit);
    return outcome === 'ok' || outcome === 'limit' ? outcome : 'unavailable';
  } catch {
    return 'unavailable';
  }
}

export class LegalChatBudgetError extends Error {
  constructor(readonly reason: BudgetRefusal) {
    super('LEGAL_CHAT_BUDGET_REFUSED');
    this.name = 'LegalChatBudgetError';
  }
}

/** Wraps a model so that every call is authorized first. A refusal throws before the provider is reached. */
export function guardLegalModel(model: LegalModel, authorize: () => Promise<BudgetDecision>): LegalModel {
  return async (request: LegalModelRequest): Promise<LegalModelResult> => {
    const decision = await authorize();
    if (decision.allowed === false) throw new LegalChatBudgetError(decision.reason);
    return model(request);
  };
}
