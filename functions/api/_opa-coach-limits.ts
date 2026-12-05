/**
 * Configurable rate limits for the free OPA Coach path (rag-query with focus "family-advocate").
 *
 * Two limits, both checked by the existing per-isolate limiter in _rate-limit.ts:
 *  - per verified account (uid): stops one signed-in account from hammering the model. Signed-in parents are the
 *    ones with a real session identity, so this limit does not punish a shared household IP.
 *  - per IP: stops anonymous bursts. It is set higher than the uid limit because several parents can share one
 *    IP (a library, a shelter, a family router).
 *
 * Defaults are the proposed production defaults and are documented in engineering/OPA_COACH_RATE_LIMITS.md. Each value
 * can be overridden per environment with the variables below. An invalid value falls back to its default; it never
 * disables the limit. Only OPA_COACH_RATE_LIMIT_ENABLED=false turns the limits off, and that must be set deliberately.
 *
 * Not enabled in production until Chris approves the defaults. The code default is "on" on this branch, and the
 * branch is not deployed.
 */
import type { RateLimitRule } from './_rate-limit';

export type OpaCoachEnv = {
  OPA_COACH_RATE_LIMIT_ENABLED?: string;
  OPA_COACH_UID_LIMIT?: string;
  OPA_COACH_IP_LIMIT?: string;
  OPA_COACH_WINDOW_MINUTES?: string;
};

export const OPA_COACH_DEFAULTS = {
  uidLimit: 30,
  ipLimit: 60,
  windowMinutes: 15,
} as const;

export const OPA_COACH_BOUNDS = {
  uidLimit: { min: 1, max: 10_000 },
  ipLimit: { min: 1, max: 100_000 },
  windowMinutes: { min: 1, max: 1_440 },
} as const;

export type OpaCoachLimits = {
  enabled: boolean;
  uid: RateLimitRule;
  ip: RateLimitRule;
};

/** Whole number inside [min, max], or the fallback. Rejects blanks, decimals, signs, and text. */
export function parseBoundedInt(raw: string | undefined, fallback: number, bounds: { min: number; max: number }): number {
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return fallback;
  const value = Number(trimmed);
  return value >= bounds.min && value <= bounds.max ? value : fallback;
}

export function opaCoachLimits(env: OpaCoachEnv = {}): OpaCoachLimits {
  const windowMinutes = parseBoundedInt(env.OPA_COACH_WINDOW_MINUTES, OPA_COACH_DEFAULTS.windowMinutes, OPA_COACH_BOUNDS.windowMinutes);
  const windowMs = windowMinutes * 60_000;
  return {
    enabled: env.OPA_COACH_RATE_LIMIT_ENABLED?.trim().toLowerCase() !== 'false',
    uid: {
      limit: parseBoundedInt(env.OPA_COACH_UID_LIMIT, OPA_COACH_DEFAULTS.uidLimit, OPA_COACH_BOUNDS.uidLimit),
      windowMs,
    },
    ip: {
      limit: parseBoundedInt(env.OPA_COACH_IP_LIMIT, OPA_COACH_DEFAULTS.ipLimit, OPA_COACH_BOUNDS.ipLimit),
      windowMs,
    },
  };
}
