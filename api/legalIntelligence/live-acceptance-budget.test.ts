import { describe, expect, it } from 'vitest';
import { LIVE_TEST_CAP_USD, SpendLedger, estimatePlan, worstCaseUsd } from '../../shared/legal-intelligence/live-acceptance-budget';

const PRICE = { input: 3, output: 15 };

describe('live acceptance budget', () => {
  it('has a $5 cap', () => {
    expect(LIVE_TEST_CAP_USD).toBe(5);
  });

  it('prices a plan from the supplied rates and reports whether it fits the cap', () => {
    const est = estimatePlan([{ label: 'a', inputTokens: 1_000_000, outputTokens: 0 }], PRICE);
    expect(est.totalUsd).toBeCloseTo(3);
    expect(est.withinCap).toBe(true);
    const over = estimatePlan([{ label: 'b', inputTokens: 0, outputTokens: 1_000_000 }], PRICE);
    expect(over.totalUsd).toBeCloseTo(15);
    expect(over.withinCap).toBe(false);
  });

  it('rejects a missing, negative or non-finite rate or token count', () => {
    expect(() => estimatePlan([], { input: Number.NaN, output: 1 })).toThrow();
    expect(() => estimatePlan([{ label: 'x', inputTokens: -1, outputTokens: 0 }], PRICE)).toThrow();
    expect(() => worstCaseUsd(10, Number.POSITIVE_INFINITY, PRICE)).toThrow();
  });

  it('refuses a reservation that would pass the cap before any request is sent', () => {
    const ledger = new SpendLedger(5);
    ledger.reserve(4);
    expect(() => ledger.reserve(1.5)).toThrow('LIVE_TEST_BUDGET_EXCEEDED');
  });

  it('settles to the actual cost and frees the unused reservation', () => {
    const ledger = new SpendLedger(5);
    const r = ledger.reserve(4);
    ledger.settle(r, 0.5);
    expect(ledger.spentUsd).toBeCloseTo(0.5);
    expect(() => ledger.reserve(4.4)).not.toThrow();
  });

  it('releases a reservation for a request that failed before it was billed', () => {
    const ledger = new SpendLedger(5);
    const r = ledger.reserve(4);
    ledger.release(r);
    expect(ledger.spentUsd).toBe(0);
    expect(() => ledger.reserve(4.9)).not.toThrow();
  });

  it('computes a worst-case cost that includes the output ceiling', () => {
    expect(worstCaseUsd(1_000_000, 1_000_000, PRICE)).toBeCloseTo(18);
  });
});
