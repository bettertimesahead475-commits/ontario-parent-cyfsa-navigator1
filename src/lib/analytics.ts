// ---------------------------------------------------------------------------
// analytics.ts — browser side of campaign analytics. OFF by default.
//
// Nothing is sent or stored unless BOTH:
//   1. the build sets VITE_ANALYTICS_ENABLED=true, and
//   2. the visitor has explicitly granted consent (setAnalyticsConsent(true)).
// Without both, every function here is a no-op. No cookies are set. Attribution
// is kept in localStorage only after consent, and only as campaign-level UTM values.
// ---------------------------------------------------------------------------
import {
  ATTRIBUTION_KEYS,
  MAX_PAYLOAD_BYTES,
  isSafeLabel,
  mergeFirstTouch,
  normalizeAnalyticsPath,
  parseAttribution,
  sanitizeAnalyticsEvent,
  type Attribution,
  type AnalyticsEventName,
  type AnalyticsTier,
} from '../../shared/campaignAnalytics';

const CONSENT_KEY = 'cyfsa_analytics_consent';
const ATTRIBUTION_KEY = 'cyfsa_first_touch';
const INTERNAL_KEY = 'cyfsa_analytics_internal';
const ENDPOINT = '/api/analytics-event';

function storage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

/** Local, preview and staging hosts are never customer traffic. Production is cyfsanavigator.com only. */
export function isNonProductionHost(hostname: string | null | undefined): boolean {
  if (!hostname) return true;
  const h = hostname.toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h.endsWith('.pages.dev') || h.endsWith('.workers.dev') || h.endsWith('.local');
}

export function isAnalyticsBuildEnabled(): boolean {
  return import.meta.env.VITE_ANALYTICS_ENABLED === 'true';
}

/** Persistent browser opt-out for owner and internal testing, independent of consent. */
export function setInternalAnalyticsExcluded(excluded: boolean): void {
  // With analytics off in this build there is nothing to opt out of: write nothing (the admin console stores nothing in the browser).
  if (excluded && !isAnalyticsBuildEnabled()) return;
  try {
    const s = storage();
    if (!s) return;
    if (excluded) { s.setItem(INTERNAL_KEY, 'true'); s.removeItem(ATTRIBUTION_KEY); }
    else s.removeItem(INTERNAL_KEY);
  } catch { /* Analytics must not interrupt the application. */ }
}

export function isInternalAnalyticsExcluded(): boolean {
  try { return storage()?.getItem(INTERNAL_KEY) === 'true'; }
  catch { return true; }
}

export function hasAnalyticsConsent(): boolean {
  return storage()?.getItem(CONSENT_KEY) === 'granted';
}

/** True once the visitor has accepted or declined. Used to decide whether to show the banner. */
export function hasAnalyticsDecision(): boolean {
  const value = storage()?.getItem(CONSENT_KEY);
  return value === 'granted' || value === 'denied';
}

/** Records the visitor's choice. Declining or withdrawing also erases stored attribution. */
export function setAnalyticsConsent(granted: boolean): void {
  const s = storage();
  if (!s) return;
  s.setItem(CONSENT_KEY, granted ? 'granted' : 'denied');
  if (!granted) s.removeItem(ATTRIBUTION_KEY);
}

function readStoredAttribution(): Attribution | undefined {
  const raw = storage()?.getItem(ATTRIBUTION_KEY);
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: Attribution = {};
    for (const key of ATTRIBUTION_KEYS) {
      if (isSafeLabel(parsed[key])) out[key] = parsed[key] as string;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  } catch {
    return undefined;
  }
}

/** Stores the first campaign that brought this browser to the site. Later visits never overwrite it. */
export function captureFirstTouch(search: string = typeof window !== 'undefined' ? window.location.search : ''): void {
  if (!isAnalyticsBuildEnabled() || isInternalAnalyticsExcluded() || !hasAnalyticsConsent()) return;
  if (typeof window !== 'undefined' && isNonProductionHost(window.location.hostname)) return;
  const incoming = parseAttribution(search);
  if (!incoming) return;
  const merged = mergeFirstTouch(readStoredAttribution(), incoming);
  if (merged) storage()?.setItem(ATTRIBUTION_KEY, JSON.stringify(merged));
}

/**
 * Sends one allowlisted event. The payload is re-validated before sending, so a
 * caller cannot smuggle extra fields. Uses sendBeacon, falling back to a keepalive fetch.
 */
export function trackEvent(event: AnalyticsEventName, options: { pathname?: string; valueCents?: number; tier?: AnalyticsTier } = {}): void {
  // Fire-and-forget: every failure is swallowed so a user flow can never depend on analytics.
  try {
    if (!isAnalyticsBuildEnabled() || isInternalAnalyticsExcluded() || !hasAnalyticsConsent()) return;
    if (typeof window === 'undefined' || isNonProductionHost(window.location.hostname)) return;

    const payload = sanitizeAnalyticsEvent({
      event,
      path: normalizeAnalyticsPath(options.pathname ?? window.location.pathname),
      attribution: readStoredAttribution(),
      ...(options.valueCents !== undefined ? { valueCents: options.valueCents } : {}),
      ...(options.tier !== undefined ? { tier: options.tier } : {}),
    });
    if (!payload) return;

    const body = JSON.stringify(payload);
    if (body.length > MAX_PAYLOAD_BYTES) return;

    if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
      const sent = navigator.sendBeacon(ENDPOINT, new Blob([body], { type: 'application/json' }));
      if (sent) return;
    }
    void fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive: true,
      credentials: 'omit',
    }).catch(() => undefined);
  } catch {
    // Analytics must never affect the user's flow.
  }
}
