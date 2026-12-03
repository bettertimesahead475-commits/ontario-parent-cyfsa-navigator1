// Event allowlist and strict validation. Pure. An event that does not match the schema exactly is rejected.
import { CAMPAIGN_SOURCES, type CampaignTags } from './campaign';

export const EVENT_NAMES = [
  'page_view',
  'registration_completed',
  'free_scan_started',
  'free_scan_completed',
  'checkout_initiated',
  'institutional_inquiry_submitted',
  'sponsorship_inquiry_submitted',
] as const;
export type EventName = (typeof EVENT_NAMES)[number];

export const PAGE_KEYS = [
  'landing',
  'pricing',
  'analysis_example',
  'cas_powers_rights',
  'privacy',
  'data_deletion',
  'free_scan',
  'registration',
  'checkout',
  'institutional',
  'sponsorship',
  'other_public',
] as const;
export type PageKey = (typeof PAGE_KEYS)[number];

export const DEVICE_CATEGORIES = ['desktop', 'mobile', 'tablet', 'unknown'] as const;
export type DeviceCategory = (typeof DEVICE_CATEGORIES)[number];

/** The only fields an event may carry. Anything else rejects the whole event. */
const ALLOWED_FIELDS = new Set(['event', 'page', 'device', 'country', 'source', 'medium', 'campaign', 'content', 'term']);

export interface AnalyticsEvent {
  event: EventName;
  page: PageKey;
  device: DeviceCategory;
  /** ISO 3166-1 alpha-2 from the edge, or null. */
  country: string | null;
  campaign: CampaignTags;
}

export type ValidationResult = { ok: true; event: AnalyticsEvent; rejectedCampaignFields: string[] } | { ok: false; reason: string };

const COUNTRY = /^[A-Z]{2}$/;

/**
 * Validates a client event body. `campaign` is the already-sanitized tags from parseCampaign (the server re-checks
 * each value, so a client cannot smuggle a value that the sanitizer would reject).
 */
export function validateEvent(input: unknown, edgeCountry: string | null): ValidationResult {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, reason: 'not_an_object' };
  const body = input as Record<string, unknown>;
  for (const key of Object.keys(body)) {
    if (!ALLOWED_FIELDS.has(key)) return { ok: false, reason: 'unknown_field' };
  }
  if (!(EVENT_NAMES as readonly string[]).includes(String(body.event))) return { ok: false, reason: 'unknown_event' };
  const page = (PAGE_KEYS as readonly string[]).includes(String(body.page)) ? (body.page as PageKey) : 'other_public';
  const device = (DEVICE_CATEGORIES as readonly string[]).includes(String(body.device)) ? (body.device as DeviceCategory) : 'unknown';
  const country = edgeCountry && COUNTRY.test(edgeCountry) ? edgeCountry : null;

  const rejected: string[] = [];
  const pick = (value: unknown, pattern: RegExp, name: string): string | null => {
    if (value === undefined || value === null || value === '') return null;
    const v = String(value).trim().toLowerCase();
    if (pattern.test(v)) return v;
    rejected.push(name);
    return null;
  };
  const slug = /^[a-z0-9_-]{1,60}$/;
  const medium = /^[a-z0-9_]{1,40}$/;
  const sourceValue = body.source === undefined || body.source === null || body.source === '' ? null : String(body.source).trim().toLowerCase();
  let source: CampaignTags['source'] = null;
  if (sourceValue !== null) {
    if ((CAMPAIGN_SOURCES as readonly string[]).includes(sourceValue)) source = sourceValue as CampaignTags['source'];
    else rejected.push('source');
  }

  return {
    ok: true,
    event: {
      event: body.event as EventName,
      page,
      device,
      country,
      campaign: {
        source,
        medium: pick(body.medium, medium, 'medium'),
        campaign: pick(body.campaign, slug, 'campaign'),
        content: pick(body.content, slug, 'content'),
        term: pick(body.term, slug, 'term'),
      },
    },
    rejectedCampaignFields: rejected,
  };
}
