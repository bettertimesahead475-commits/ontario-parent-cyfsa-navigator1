import { describe, expect, it, vi } from 'vitest';
import { authorizeLegalModelCall, guardLegalModel, LegalChatBudgetError, parseBudgetLimit, type CapCounter } from '../../shared/legal-intelligence/chat-budget';
import type { LegalModel } from '../../shared/legal-intelligence/llm-port';

const NOW = new Date('2026-12-07T12:00:00Z');
/** In-memory counter with real limit semantics: ok until the limit is reached, then limit. */
function memCounter(): { counter: CapCounter; calls: string[]; counts: Map<string, number> } {
  const counts = new Map<string, number>();
  const calls: string[] = [];
  const counter: CapCounter = async (key, limit) => {
    calls.push(key);
    const n = counts.get(key) ?? 0;
    if (n >= limit) return 'limit';
    counts.set(key, n + 1);
    return 'ok';
  };
  return { counter, calls, counts };
}

describe('legal assistant budget controls (synthetic, no provider)', () => {
  it('emergency stop refuses first and touches no counter', async () => {
    const m = memCounter();
    const d = await authorizeLegalModelCall({ env: { LEGAL_CHAT_EMERGENCY_STOP: 'true' }, uid: 'u1', counter: m.counter, now: NOW });
    expect(d).toEqual({ allowed: false, reason: 'emergency_stop' });
    expect(m.calls).toEqual([]);
  });

  it('only the exact string "true" activates the emergency stop', async () => {
    const m = memCounter();
    for (const v of ['TRUE', '1', 'yes']) {
      const d = await authorizeLegalModelCall({ env: { LEGAL_CHAT_EMERGENCY_STOP: v }, uid: 'u1', counter: m.counter, now: NOW });
      expect(d.allowed, v).toBe(true);
    }
  });

  it('counts per account and per platform, and stops at the per-account limit', async () => {
    const m = memCounter();
    const env = { LEGAL_CHAT_USER_DAILY_CALLS: '2', LEGAL_CHAT_GLOBAL_DAILY_CALLS: '100' };
    const results = [];
    for (let i = 0; i < 3; i++) results.push(await authorizeLegalModelCall({ env, uid: 'alice', counter: m.counter, now: NOW }));
    expect(results.map(r => r.allowed)).toEqual([true, true, false]);
    expect(results[2]).toEqual({ allowed: false, reason: 'user_limit' });
  });

  it('one account cannot use up another account’s allowance', async () => {
    const m = memCounter();
    const env = { LEGAL_CHAT_USER_DAILY_CALLS: '1', LEGAL_CHAT_GLOBAL_DAILY_CALLS: '100' };
    expect((await authorizeLegalModelCall({ env, uid: 'alice', counter: m.counter, now: NOW })).allowed).toBe(true);
    expect((await authorizeLegalModelCall({ env, uid: 'bob', counter: m.counter, now: NOW })).allowed).toBe(true);
    expect((await authorizeLegalModelCall({ env, uid: 'alice', counter: m.counter, now: NOW })).allowed).toBe(false);
  });

  it('the platform-wide limit refuses even when the account has allowance left', async () => {
    const m = memCounter();
    const env = { LEGAL_CHAT_USER_DAILY_CALLS: '10', LEGAL_CHAT_GLOBAL_DAILY_CALLS: '1' };
    expect((await authorizeLegalModelCall({ env, uid: 'alice', counter: m.counter, now: NOW })).allowed).toBe(true);
    expect(await authorizeLegalModelCall({ env, uid: 'bob', counter: m.counter, now: NOW })).toEqual({ allowed: false, reason: 'global_limit' });
  });

  it('a counter that is unavailable or throws refuses, and never allows', async () => {
    const down: CapCounter = async () => 'unavailable';
    const boom: CapCounter = async () => { throw new Error('network'); };
    for (const counter of [down, boom]) {
      const d = await authorizeLegalModelCall({ env: {}, uid: 'u1', counter, now: NOW });
      expect(d).toEqual({ allowed: false, reason: 'counter_unavailable' });
    }
  });

  it('a malformed configured cap refuses rather than falling back to the default', async () => {
    for (const raw of ['ten', '-1', '1.5', '1e3', ' 2x']) {
      const m = memCounter();
      const d = await authorizeLegalModelCall({ env: { LEGAL_CHAT_USER_DAILY_CALLS: raw }, uid: 'u1', counter: m.counter, now: NOW });
      expect(d, raw).toEqual({ allowed: false, reason: 'user_limit' });
      expect(m.calls, raw).toEqual([]);
    }
  });

  it('parses only unset/empty as default; zero refuses', () => {
    expect(parseBudgetLimit(undefined, 7)).toBe(7);
    expect(parseBudgetLimit('   ', 7)).toBe(7);
    expect(parseBudgetLimit('0', 7)).toBe(0);
    expect(parseBudgetLimit('12', 7)).toBe(12);
  });

  it('a refused call never reaches the provider, and the refusal is a typed error', async () => {
    const provider = vi.fn<LegalModel>(async () => ({ text: 'x', model: 'm', inputTokens: 1, outputTokens: 1 }));
    const guarded = guardLegalModel(provider, async () => ({ allowed: false, reason: 'global_limit' }));
    await expect(guarded({ system: 's', user: 'u', maxTokens: 10, timeoutMs: 1000 })).rejects.toBeInstanceOf(LegalChatBudgetError);
    expect(provider).not.toHaveBeenCalled();
  });

  it('an allowed call reaches the provider exactly once', async () => {
    const provider = vi.fn<LegalModel>(async () => ({ text: 'ok', model: 'm', inputTokens: 1, outputTokens: 1 }));
    const guarded = guardLegalModel(provider, async () => ({ allowed: true }));
    const out = await guarded({ system: 's', user: 'u', maxTokens: 10, timeoutMs: 1000 });
    expect(out.text).toBe('ok');
    expect(provider).toHaveBeenCalledTimes(1);
  });
});
