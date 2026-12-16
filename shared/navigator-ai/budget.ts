/**
 * Paid-call authorization for the Navigator assistant. Same fail-closed primitives as the legal-chat budget,
 * with its own counters so a conversation does not consume the legal-chat narrative allowance.
 * Any emergency stop (Navigator, legal chat or platform-wide) refuses before a counter is touched.
 */
import { parseBudgetLimit, utcDay, type BudgetDecision, type CapCounter, type CapOutcome } from '../legal-intelligence/chat-budget';
import { authorizeGlobalAiCall, type GlobalAiBudgetEnv } from '../legal-intelligence/global-ai-budget';

export const NAVIGATOR_BUDGET_DEFAULTS = {
  NAVIGATOR_USER_DAILY_CALLS: 60,
  NAVIGATOR_GLOBAL_DAILY_CALLS: 1000,
} as const;

export interface NavigatorBudgetEnv extends GlobalAiBudgetEnv {
  NAVIGATOR_EMERGENCY_STOP?: string;
  LEGAL_CHAT_EMERGENCY_STOP?: string;
  NAVIGATOR_USER_DAILY_CALLS?: string;
  NAVIGATOR_GLOBAL_DAILY_CALLS?: string;
}

async function take(counter: CapCounter, key: string, limit: number): Promise<CapOutcome> {
  if (limit <= 0) return 'limit';
  try {
    const outcome = await counter(key, limit);
    return outcome === 'ok' || outcome === 'limit' ? outcome : 'unavailable';
  } catch {
    return 'unavailable';
  }
}

export async function authorizeNavigatorCall(input: { env: NavigatorBudgetEnv; uid: string; counter: CapCounter; now?: Date }): Promise<BudgetDecision> {
  const { env } = input;
  if (env.NAVIGATOR_EMERGENCY_STOP === 'true' || env.LEGAL_CHAT_EMERGENCY_STOP === 'true' || env.AI_EMERGENCY_STOP === 'true') {
    return { allowed: false, reason: 'emergency_stop' };
  }
  const now = input.now ?? new Date();
  const day = utcDay(now);
  const user = await take(input.counter, `nvu:${input.uid}:${day}`, parseBudgetLimit(env.NAVIGATOR_USER_DAILY_CALLS, NAVIGATOR_BUDGET_DEFAULTS.NAVIGATOR_USER_DAILY_CALLS));
  if (user === 'limit') return { allowed: false, reason: 'user_limit' };
  if (user !== 'ok') return { allowed: false, reason: 'counter_unavailable' };
  const global = await take(input.counter, `nvg:${day}`, parseBudgetLimit(env.NAVIGATOR_GLOBAL_DAILY_CALLS, NAVIGATOR_BUDGET_DEFAULTS.NAVIGATOR_GLOBAL_DAILY_CALLS));
  if (global === 'limit') return { allowed: false, reason: 'global_limit' };
  if (global !== 'ok') return { allowed: false, reason: 'counter_unavailable' };
  const platform = await authorizeGlobalAiCall({ env, counter: input.counter, now });
  if (platform.allowed === false) return { allowed: false, reason: platform.reason };
  return { allowed: true };
}
