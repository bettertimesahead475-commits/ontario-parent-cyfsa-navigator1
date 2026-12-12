/**
 * Per-turn cost estimates and ceilings. Rates are USD per million tokens.
 * UNVERIFIED: the Anthropic rates are the ones already recorded in this repository (shared/analysisBudget.ts and
 * api/services/analyzerModels.ts); Opus uses the highest rate seen. Any model not listed, including every OpenAI and
 * Gemini model, is charged at the highest rate, so an unknown model can only make a ceiling tighter.
 * The owner can replace the card with NAVIGATOR_RATE_CARD (JSON) after checking current provider pricing pages.
 */
import type { ModelSpec } from './types';

export interface Rate { input: number; output: number }

export const HIGHEST_RATE: Rate = { input: 10, output: 50 };

export const DEFAULT_RATE_CARD: Record<string, Rate> = {
  'anthropic:claude-haiku-5-5': { input: 0.1, output: 0.5 },
  'anthropic:claude-sonnet-5': { input: 2, output: 10 },
  'anthropic:claude-sonnet-5-5': { input: 2, output: 10 },
  'anthropic:claude-opus-5': { input: 10, output: 50 },
};

export function parseRateCard(raw: string | undefined): Record<string, Rate> {
  if (!raw) return DEFAULT_RATE_CARD;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: Record<string, Rate> = {};
    for (const [key, value] of Object.entries(parsed)) {
      const r = value as Partial<Rate>;
      if (typeof r?.input === 'number' && typeof r?.output === 'number' && r.input >= 0 && r.output >= 0) out[key] = { input: r.input, output: r.output };
    }
    return Object.keys(out).length ? out : DEFAULT_RATE_CARD;
  } catch {
    return DEFAULT_RATE_CARD;
  }
}

export function rateFor(spec: ModelSpec, card: Record<string, Rate> = DEFAULT_RATE_CARD): Rate {
  return card[spec.provider + ':' + spec.model] ?? HIGHEST_RATE;
}

export function costUsd(spec: ModelSpec, inputTokens: number, outputTokens: number, card?: Record<string, Rate>): number {
  const rate = rateFor(spec, card);
  return (inputTokens * rate.input + outputTokens * rate.output) / 1_000_000;
}

/** Conservative token estimate: 3 characters per token over-counts English text, so ceilings err on the safe side. */
export function estimateTokens(chars: number): number {
  return Math.ceil(chars / 3);
}

/** Worst-case cost of one call before it is made: full prompt plus every allowed output token. */
export function worstCaseCostUsd(spec: ModelSpec, promptChars: number, maxOutputTokens: number, card?: Record<string, Rate>): number {
  return costUsd(spec, estimateTokens(promptChars), maxOutputTokens, card);
}

export const DEFAULT_MAX_TURN_COST_USD = 0.5;

export function parseMaxTurnCost(raw: string | undefined): number {
  const n = raw === undefined ? Number.NaN : Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_MAX_TURN_COST_USD;
}
