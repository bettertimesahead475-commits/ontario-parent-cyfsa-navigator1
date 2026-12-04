/**
 * Spending guard for the live AI acceptance test. No provider is called from this module.
 *
 * - Prices come from the caller, never from this file, so a stale price cannot quietly change the estimate.
 * - Every planned call is priced before any run, and the total must be within the cap.
 * - During a run, budget is reserved before each provider request and reconciled with the real usage afterwards.
 *   A request that would exceed the cap is refused before it is sent.
 */
export const LIVE_TEST_CAP_USD = 5;

export interface PriceUsdPerMillionTokens {
  input: number;
  output: number;
}

export interface PlannedCall {
  label: string;
  inputTokens: number;
  outputTokens: number;
}

export interface CostEstimate {
  totalUsd: number;
  capUsd: number;
  withinCap: boolean;
  lines: Array<{ label: string; usd: number }>;
}

function assertNonNegativeFinite(value: number, name: string): void {
  if (!Number.isFinite(value) || value < 0) throw new Error(`${name} must be a finite, non-negative number`);
}

/** Prices a plan with the supplied rates. Throws when a rate or token count is missing or invalid. */
export function estimatePlan(plan: PlannedCall[], price: PriceUsdPerMillionTokens, capUsd = LIVE_TEST_CAP_USD): CostEstimate {
  assertNonNegativeFinite(price.input, 'price.input');
  assertNonNegativeFinite(price.output, 'price.output');
  const lines = plan.map((c) => {
    assertNonNegativeFinite(c.inputTokens, `${c.label}.inputTokens`);
    assertNonNegativeFinite(c.outputTokens, `${c.label}.outputTokens`);
    const usd = (c.inputTokens * price.input + c.outputTokens * price.output) / 1_000_000;
    return { label: c.label, usd };
  });
  const totalUsd = lines.reduce((sum, l) => sum + l.usd, 0);
  return { totalUsd, capUsd, withinCap: totalUsd <= capUsd, lines };
}

/** Tracks reserved and actual spend during a run. A reservation that would pass the cap is refused. */
export class SpendLedger {
  private committed = 0;
  private reserved = 0;

  constructor(readonly capUsd = LIVE_TEST_CAP_USD) {
    assertNonNegativeFinite(capUsd, 'capUsd');
  }

  get spentUsd(): number {
    return this.committed;
  }

  /** Reserves the worst-case cost of one request. Throws before any provider request when it would exceed the cap. */
  reserve(maxUsd: number): number {
    assertNonNegativeFinite(maxUsd, 'maxUsd');
    if (this.committed + this.reserved + maxUsd > this.capUsd) {
      throw new Error('LIVE_TEST_BUDGET_EXCEEDED');
    }
    this.reserved += maxUsd;
    return maxUsd;
  }

  /** Replaces a reservation with the actual cost of the completed request. */
  settle(reservedUsd: number, actualUsd: number): void {
    assertNonNegativeFinite(actualUsd, 'actualUsd');
    this.reserved = Math.max(0, this.reserved - reservedUsd);
    this.committed += actualUsd;
  }

  /** Releases a reservation for a request that failed before it was billed. */
  release(reservedUsd: number): void {
    this.reserved = Math.max(0, this.reserved - reservedUsd);
  }
}

/** Worst-case cost of one request: the input and the output ceiling, both priced. */
export function worstCaseUsd(inputTokens: number, maxOutputTokens: number, price: PriceUsdPerMillionTokens): number {
  assertNonNegativeFinite(inputTokens, 'inputTokens');
  assertNonNegativeFinite(maxOutputTokens, 'maxOutputTokens');
  return (inputTokens * price.input + maxOutputTokens * price.output) / 1_000_000;
}
