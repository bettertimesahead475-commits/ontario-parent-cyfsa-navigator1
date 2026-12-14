// ---------------------------------------------------------------------------
// campaignAnalytics.ts — privacy-first event schema for campaign measurement.
//
// Shared by the browser (src/lib/analytics.ts) and the Cloudflare Pages
// Function (functions/api/analytics-event.ts). Everything an event may contain
// is an ALLOWLIST. Anything else is rejected, never silently stored.
//
// Hard rules (enforced by sanitizeAnalyticsEvent and tested):
//   - Never accept case content, document text, names, emails, phone numbers,
//     addresses, child details, free text, user/session ids, IP-derived data or
//     full URLs. Only a fixed event name, a fixed route label and slug-shaped
//     UTM values can get through.
//   - No query strings or hashes are ever stored (they can carry case details).
//   - Attribution is first-touch and campaign-level only (utm_source, utm_medium,
//     utm_campaign, utm_content). utm_term is deliberately excluded because it
//     is free text.
// ---------------------------------------------------------------------------

export const ANALYTICS_EVENTS = [
  'page_view',
  'analysis_completed',
  'analysis_failed',
  'signup_completed',
  'purchase_completed',
] as const;
export type AnalyticsEventName = (typeof ANALYTICS_EVENTS)[number];

/** Public, non-personal routes that may be reported. Anything else is "other". */
export const ANALYTICS_PATHS = [
  '/',
  '/45-day-roadmap',
  '/analysis-example',
  '/cas-powers-rights',
  '/cyfsa-guide',
  '/cyfsa-procedure',
  '/charter-rights',
  '/child-development',
  '/data-deletion',
  '/defense-strategies',
  '/document-analyzer',
  '/family-court',
  '/five-day-rule',
  '/investigation',
  '/lawyers',
  '/lawyers/:id',
  '/learn',
  '/pricing',
  '/privacy',
  '/rights',
  '/signup',
  '/start',
  '/templates',
  '/upgrade',
  '/voice-assistant',
  'other',
] as const;
export type AnalyticsPath = (typeof ANALYTICS_PATHS)[number];

/** Account tier at the time of an analysis, from the entitlement already loaded by the client. */
export const ANALYTICS_TIERS = ['free', 'paid'] as const;
export type AnalyticsTier = (typeof ANALYTICS_TIERS)[number];

export const ATTRIBUTION_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content'] as const;
export type AttributionKey = (typeof ATTRIBUTION_KEYS)[number];
export type Attribution = Partial<Record<AttributionKey, string>>;

/** Campaign values are slugs only: lowercase letters, digits and hyphens. */
export const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

/** Optional, bounded, non-identifying conversion value in whole cents (CAD). */
export const MAX_VALUE_CENTS = 1_000_000;

export const MAX_PAYLOAD_BYTES = 2048;

export interface AnalyticsEvent {
  event: AnalyticsEventName;
  path: AnalyticsPath;
  attribution?: Attribution;
  valueCents?: number;
  tier?: AnalyticsTier;
}

const ALLOWED_TOP_KEYS = new Set(['event', 'path', 'attribution', 'valueCents', 'tier']);
const ALLOWED_ATTRIBUTION_KEYS = new Set<string>(ATTRIBUTION_KEYS);

// Defence in depth: even if a future caller adds a field, these names must never
// reach analytics, and any string shaped like an email, phone number or URL is refused.
export const FORBIDDEN_KEY_PATTERN = /(name|email|mail|phone|address|postal|sin|case|matter|doc|file|text|content|body|message|note|user|uid|session|token|cookie|ip|child|ssn|dob|birth|location|lat|lng|query|search|q|referrer|url|utm_term)/i;
// Linear string checks on purpose: nested-quantifier regexes can backtrack super-linearly on crafted input.
function looksLikeEmail(value: string): boolean {
  return value.includes('@');
}
function looksLikePhone(value: string): boolean {
  // Seven or more digits anywhere in the label, whatever separators are used.
  return value.replace(/\D/g, '').length >= 7;
}
function looksLikeUrl(value: string): boolean {
  const lower = value.toLowerCase();
  return lower.includes('://') || lower.includes('www.');
}

export function isAnalyticsEventName(value: unknown): value is AnalyticsEventName {
  return typeof value === 'string' && (ANALYTICS_EVENTS as readonly string[]).includes(value);
}

export function isAnalyticsPath(value: unknown): value is AnalyticsPath {
  return typeof value === 'string' && (ANALYTICS_PATHS as readonly string[]).includes(value);
}

/**
 * Maps a browser pathname to an allowlisted label. Query strings and hashes are
 * dropped entirely; unknown or private routes become "other".
 */
export function normalizeAnalyticsPath(pathname: string | null | undefined): AnalyticsPath {
  if (typeof pathname !== 'string' || !pathname.startsWith('/')) return 'other';
  let clean = pathname.split(/[?#]/)[0];
  while (clean.length > 1 && clean.endsWith('/')) clean = clean.slice(0, -1);
  clean = clean || '/';
  if (isAnalyticsPath(clean)) return clean;
  if (/^\/lawyers\/[^/]+$/.test(clean)) return '/lawyers/:id';
  return 'other';
}

/** True when a string is safe to store as an analytics label: a slug, short, and not PII-shaped. */
export function isSafeLabel(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value.length > 40 || !SLUG_PATTERN.test(value)) return false;
  return !(looksLikeEmail(value) || looksLikePhone(value) || looksLikeUrl(value));
}

/**
 * Ad platforms and people often write campaign tags with underscores ("Ontario_Parent_30d"). Lowercase the value and
 * turn underscores into hyphens so the tag is kept as "ontario-parent-30d" instead of being dropped. Spaces and
 * other characters are deliberately NOT folded: a value with spaces is free text and stays rejected by isSafeLabel.
 */
export function normalizeCampaignValue(raw: string): string {
  return raw.trim().toLowerCase().replace(/_+/g, '-');
}

/** Reads only the allowlisted UTM keys from a query string. Values are normalized, then dropped if still invalid. */
export function parseAttribution(search: string | null | undefined): Attribution | undefined {
  if (!search) return undefined;
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  } catch {
    return undefined;
  }
  const out: Attribution = {};
  for (const key of ATTRIBUTION_KEYS) {
    const raw = params.get(key);
    if (raw === null) continue;
    const value = normalizeCampaignValue(raw);
    if (isSafeLabel(value)) out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** First-touch: an existing stored attribution is never overwritten by a later visit. */
export function mergeFirstTouch(existing: Attribution | undefined, incoming: Attribution | undefined): Attribution | undefined {
  if (existing && Object.keys(existing).length > 0) return existing;
  return incoming;
}

export class AnalyticsRejectedError extends Error {
  constructor(reason: string) {
    super(`analytics event rejected: ${reason}`);
    this.name = 'AnalyticsRejectedError';
  }
}

/**
 * Validates an untrusted payload against the allowlist. Returns a clean event
 * object containing only allowed keys, or null when anything is outside the
 * schema. Null is the only result for unknown keys, free text or PII-shaped values.
 */
export function sanitizeAnalyticsEvent(input: unknown): AnalyticsEvent | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const raw = input as Record<string, unknown>;

  for (const key of Object.keys(raw)) {
    if (!ALLOWED_TOP_KEYS.has(key)) return null;
  }
  if (!isAnalyticsEventName(raw.event)) return null;
  if (!isAnalyticsPath(raw.path)) return null;

  const event: AnalyticsEvent = { event: raw.event, path: raw.path };

  if (raw.attribution !== undefined) {
    if (!raw.attribution || typeof raw.attribution !== 'object' || Array.isArray(raw.attribution)) return null;
    const attr: Attribution = {};
    for (const [key, value] of Object.entries(raw.attribution as Record<string, unknown>)) {
      if (!ALLOWED_ATTRIBUTION_KEYS.has(key)) return null;
      if (!isSafeLabel(value)) return null;
      attr[key as AttributionKey] = value;
    }
    if (Object.keys(attr).length > 0) event.attribution = attr;
  }

  if (raw.tier !== undefined) {
    if (raw.event !== 'analysis_completed') return null;
    if (!(ANALYTICS_TIERS as readonly unknown[]).includes(raw.tier)) return null;
    event.tier = raw.tier as AnalyticsTier;
  }

  if (raw.valueCents !== undefined) {
    const v = raw.valueCents;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > MAX_VALUE_CENTS) return null;
    if (raw.event !== 'purchase_completed') return null;
    event.valueCents = v;
  }

  return event;
}

/** Automated, monitoring and tooling traffic, which is never customer traffic. */
const AUTOMATED_UA = /bot|crawl|spider|slurp|headless|monitor|uptime|pingdom|lighthouse|preview|curl|wget|python-requests|node-fetch|go-http-client|okhttp|facebookexternalhit/i;

/** True for requests that must not be counted: crawlers, uptime checks, headless browsers and command-line tools. */
export function isAutomatedUserAgent(userAgent: string | null | undefined): boolean {
  if (!userAgent) return true;
  return AUTOMATED_UA.test(userAgent);
}

/** Column values for the campaign_events insert, in the order the statement binds them. */
export function toInsertParams(event: AnalyticsEvent): unknown[] {
  return [
    event.event,
    event.path,
    event.tier ?? null,
    event.attribution?.utm_source ?? '',
    event.attribution?.utm_medium ?? '',
    event.attribution?.utm_campaign ?? '',
    event.attribution?.utm_content ?? '',
    event.valueCents ?? 0,
  ];
}

/** Ordered, flat fields for storage: the only values that leave the request. */
export function toStorageRecord(event: AnalyticsEvent): { blobs: string[]; doubles: number[]; indexes: string[] } {
  return {
    blobs: [
      event.event,
      event.path,
      event.attribution?.utm_source ?? '',
      event.attribution?.utm_medium ?? '',
      event.attribution?.utm_campaign ?? '',
      event.attribution?.utm_content ?? '',
      event.tier ?? '',
    ],
    doubles: [1, event.valueCents ?? 0],
    indexes: [event.event],
  };
}
