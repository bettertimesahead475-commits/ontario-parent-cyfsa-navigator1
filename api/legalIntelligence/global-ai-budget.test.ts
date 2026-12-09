import { describe, expect, it, vi } from 'vitest';
import { authorizeGlobalAiCall, withGlobalAiBudget, GlobalAiBudgetError, GLOBAL_AI_DEFAULT_DAILY_CALLS } from '../../shared/legal-intelligence/global-ai-budget';
import type { CapCounter } from '../../shared/legal-intelligence/chat-budget';

const NOW = new Date('2026-12-07T12:00:00Z');
function counter(limit: number, start = 0) {
  let n = start;
  const seen: string[] = [];
  const c: CapCounter = async (key, lim) => { seen.push(key); if (n >= lim) return 'limit'; n++; return 'ok'; };
  return { c, seen, get n() { return n; } };
}

describe('global AI budget (synthetic, no provider)', () => {
  it('emergency stop refuses before any counter is touched, for every lane', async () => {
    const m = counter(10);
    const d = await authorizeGlobalAiCall({ env: { AI_EMERGENCY_STOP: 'true' }, counter: m.c, now: NOW });
    expect(d).toEqual({ allowed: false, reason: 'emergency_stop' });
    expect(m.seen).toEqual([]);
  });

  it('allows calls up to the ceiling, then refuses', async () => {
    const m = counter(2);
    const env = { AI_GLOBAL_DAILY_CALLS: '2' };
    const out = [];
    for (let i = 0; i < 3; i++) out.push((await authorizeGlobalAiCall({ env, counter: m.c, now: NOW })).allowed);
    expect(out).toEqual([true, true, false]);
  });

  it('uses the default ceiling when unset, and refuses a malformed ceiling', async () => {
    const m = counter(GLOBAL_AI_DEFAULT_DAILY_CALLS);
    expect((await authorizeGlobalAiCall({ env: {}, counter: m.c, now: NOW })).allowed).toBe(true);
    expect(m.seen[0]).toBe('aig:20261207');
    for (const raw of ['lots', '-5', '2.5']) {
      const z = counter(10);
      expect(await authorizeGlobalAiCall({ env: { AI_GLOBAL_DAILY_CALLS: raw }, counter: z.c, now: NOW }), raw).toEqual({ allowed: false, reason: 'global_limit' });
      expect(z.seen, raw).toEqual([]);
    }
  });

  it('a zero ceiling refuses every call', async () => {
    const m = counter(0);
    expect(await authorizeGlobalAiCall({ env: { AI_GLOBAL_DAILY_CALLS: '0' }, counter: m.c, now: NOW })).toEqual({ allowed: false, reason: 'global_limit' });
  });

  it('an unavailable or throwing counter refuses', async () => {
    const down: CapCounter = async () => 'unavailable';
    const boom: CapCounter = async () => { throw new Error('x'); };
    expect(await authorizeGlobalAiCall({ env: {}, counter: down, now: NOW })).toEqual({ allowed: false, reason: 'counter_unavailable' });
    expect(await authorizeGlobalAiCall({ env: {}, counter: boom, now: NOW })).toEqual({ allowed: false, reason: 'counter_unavailable' });
  });

  it('a refused call never invokes the provider; an allowed call invokes it exactly once', async () => {
    const run = vi.fn(async () => 'answer');
    await expect(withGlobalAiBudget(async () => ({ allowed: false, reason: 'global_limit' }), run)).rejects.toBeInstanceOf(GlobalAiBudgetError);
    expect(run).not.toHaveBeenCalled();
    expect(await withGlobalAiBudget(async () => ({ allowed: true }), run)).toBe('answer');
    expect(run).toHaveBeenCalledTimes(1);
  });
});
