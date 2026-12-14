// Engagement analytics use fixed categories and short-lived, random tab/view identifiers.
// This schema is separate from campaign events, payment records, and case telemetry.
export const PUBLIC_TRAFFIC_PAGES = [
  '/', '/start', '/rights', '/cas-powers-rights', '/cyfsa-procedure', '/five-day-rule',
  '/45-day-roadmap', '/cyfsa-guide', '/charter-rights', '/investigation',
  '/defense-strategies', '/pricing', '/family-court', '/child-development',
  '/learn', '/analysis-example', '/lawyers', '/privacy', '/data-deletion',
] as const;
export type TrafficPage = typeof PUBLIC_TRAFFIC_PAGES[number];
export const TRAFFIC_SOURCES = [
  'direct-unknown', 'other-referral', 'facebook', 'instagram', 'youtube', 'google',
  'bing', 'duckduckgo', 'reddit', 'linkedin', 'snapchat', 'tiktok', 'perplexity', 'email', 'qr', 'threads',
] as const;
export type TrafficSource = typeof TRAFFIC_SOURCES[number];
// Pre-registered campaign codes only. Arbitrary names, URLs and ad query values never reach the server.
export const TRAFFIC_CAMPAIGNS = ['', 'ontario_parent_30d'] as const;
export type TrafficCampaign = typeof TRAFFIC_CAMPAIGNS[number];
export const TRAFFIC_CLASSES = [
  'unknown', 'likely-visitor', 'verified-account', 'likely-bot', 'verified-bot', 'internal-unverified', 'product-test', 'owner',
] as const; // rank for a whole visit: known automation or internal traffic overrides likely-visitor
export type TrafficClass = typeof TRAFFIC_CLASSES[number];
export const TRAFFIC_MAX_ACTIVE_MS = 3_600_000;
export const TRAFFIC_WINDOW_DAYS = 30;
export const TRAFFIC_RETENTION_DAYS = 35;
export const TRAFFIC_MAX_BYTES = 768;
export const TRAFFIC_CONSENT_EVENT = 'cyfsa-traffic-choice';
// Non-CORS POSTs with no-referrer get Origin: null in browsers. Keep the
// genuine Origin for the server's strict same-origin check without sending a
// Referer, and never follow redirects (especially on the verification route).
export const TRAFFIC_REQUEST_POLICY = {
  mode: 'cors',
  referrerPolicy: 'no-referrer',
  redirect: 'error',
} as const;
export const TRAFFIC_HOST = 'cyfsanavigator.com';
export const TRAFFIC_QA_HOST = 'cyfsa-navigator-staging.pages.dev';
export const isTrafficLiveHost = (h: string) => h === TRAFFIC_HOST || h === 'www.' + TRAFFIC_HOST;
export const isTrafficQaPreview = (h: string) => /^[a-z0-9-]{1,63}\.cyfsa-navigator-staging\.pages\.dev$/.test(h);

export type TrafficVerification = 'verified-account' | 'owner' | 'internal-unverified';
const v4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const isTrafficNonce = (v: unknown): v is string => typeof v === 'string' && v4.test(v);
export const TRAFFIC_PROOF = /^(verified-account|owner|internal-unverified)\.[0-9]{10}\.[0-9a-f]{64}$/;
const dimension = <T extends string>(allowed: readonly T[], v: unknown): v is T =>
  typeof v === 'string' && allowed.includes(v as T);

export function trafficPage(path: string): TrafficPage | undefined {
  const clean = path.endsWith('/') && path.length > 1 ? path.slice(0, -1) : path;
  if (dimension(PUBLIC_TRAFFIC_PAGES, clean)) return clean;
  // All educational articles share one public category. No dynamic route values leave the browser.
  if (clean.startsWith('/learn/') && !clean.includes('?') && !clean.includes('#')) return '/learn';
  return undefined;
}

export type TrafficAttribution = { source: TrafficSource; campaign: TrafficCampaign };
export function trafficAttribution(search: string, referrer: string, ownHost: string): TrafficAttribution {
  const q = new URLSearchParams(search);
  const campaignParam = q.get('utm_campaign')?.trim().toLowerCase();
  // Keep the established database label. Only alias the known campaign, not arbitrary ad inputs.
  const campaign = campaignParam === 'ontario-parent-30d' ? 'ontario_parent_30d' : campaignParam;
  const aliases: Record<string, TrafficSource> = { fb: 'facebook', ig: 'instagram', yt: 'youtube', 'business-card': 'qr' };
  const tag = q.get('utm_source')?.trim().toLowerCase();
  const tagged = !tag ? undefined : dimension(TRAFFIC_SOURCES, tag) ? tag : Object.hasOwn(aliases, tag) ? aliases[tag] : undefined;
  let source: TrafficSource = 'direct-unknown';
  if (tagged) source = tagged;
  else if (referrer) {
    try {
      const from = new URL(referrer);
      const h = from.hostname.toLowerCase();
      const matches = (d: string) => h === d || h.endsWith('.' + d);
      if (from.protocol === 'https:' || from.protocol === 'http:') {
        if (h !== ownHost && h !== TRAFFIC_HOST && h !== 'www.' + TRAFFIC_HOST) {
          if (matches('facebook.com') || matches('fb.com') || matches('fb.me')) source = 'facebook';
          else if (matches('instagram.com')) source = 'instagram';
          else if (matches('youtube.com') || matches('youtu.be')) source = 'youtube';
          else if (['google.com', 'google.ca', 'google.co.uk', 'google.com.au'].some(matches)) source = 'google';
          else if (matches('bing.com')) source = 'bing';
          else if (matches('duckduckgo.com')) source = 'duckduckgo';
          else if (matches('reddit.com')) source = 'reddit';
          else if (matches('linkedin.com')) source = 'linkedin';
          else if (matches('snapchat.com')) source = 'snapchat';
          else if (matches('tiktok.com')) source = 'tiktok';
          else if (matches('perplexity.ai')) source = 'perplexity';
          else if (matches('threads.com') || matches('threads.net')) source = 'threads';
          else source = 'other-referral';
        }
      }
    } catch { /* include without attribution */ }
  }
  return { source, campaign: dimension(TRAFFIC_CAMPAIGNS, campaign) ? campaign : '' };
}

export type TrafficSample = TrafficAttribution & {
  visit: string; view: string; page: TrafficPage; activeMs: number;
  engaged: boolean; automated: boolean; internal: boolean; verification?: string;
};
const keys = ['visit', 'view', 'page', 'activeMs', 'engaged', 'automated', 'internal', 'source', 'campaign'];
export function sanitizeTrafficSample(raw: unknown): TrafficSample | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const s = raw as Record<string, unknown>;
  if (!keys.every(k => Object.hasOwn(s, k)) || Object.keys(s).some(k => !keys.includes(k) && k !== 'verification')) return null;
  if (s.verification !== undefined && (typeof s.verification !== 'string' || !TRAFFIC_PROOF.test(s.verification))) return null;
  if (!isTrafficNonce(s.visit) || !isTrafficNonce(s.view)) return null;
  if (!dimension(PUBLIC_TRAFFIC_PAGES, s.page) || !dimension(TRAFFIC_SOURCES, s.source) || !dimension(TRAFFIC_CAMPAIGNS, s.campaign)) return null;
  if (typeof s.activeMs !== 'number' || !Number.isSafeInteger(s.activeMs) || s.activeMs < 0 || s.activeMs > TRAFFIC_MAX_ACTIVE_MS) return null;
  if (typeof s.engaged !== 'boolean' || typeof s.automated !== 'boolean' || typeof s.internal !== 'boolean') return null;
  return { visit: s.visit, view: s.view, page: s.page, activeMs: s.activeMs, engaged: s.engaged,
    automated: s.automated, internal: s.internal, source: s.source, campaign: s.campaign,
    ...(typeof s.verification === 'string' ? { verification: s.verification } : {}) };
}

export function classifyTraffic(s: TrafficSample, inputs: {
  mode?: 'owner' | 'product-test'; verification?: TrafficVerification; userAgent?: string | null; automatedUA?: boolean; bot?: { verifiedBot?: boolean; score?: number };
} = {}): TrafficClass {
  if (inputs.mode) return inputs.mode;
  if (inputs.verification === 'owner') return 'owner';
  if (s.internal || inputs.verification === 'internal-unverified') return 'internal-unverified';
  if (inputs.bot?.verifiedBot === true) return 'verified-bot';
  const score = inputs.bot?.score;
  if (s.automated || (inputs.automatedUA && Boolean(inputs.userAgent)) || (typeof score === 'number' && score >= 1 && score < 30)) return 'likely-bot';
  if (inputs.verification === 'verified-account') return 'verified-account';
  if (s.engaged && inputs.userAgent) return 'likely-visitor';
  // Missing browser or interaction signals are not evidence of a person or a bot.
  return 'unknown';
}
