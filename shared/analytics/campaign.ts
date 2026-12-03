// Campaign attribution sanitizer. Pure: no network, no DOM.
// Accepts only allowlisted sources and slug-shaped values. Anything else is dropped, and the drop is reported, never stored.

export const CAMPAIGN_SOURCES = [
  'youtube',
  'facebook',
  'instagram',
  'tiktok',
  'organic_search',
  'institutional_email',
  'partnership',
  'direct',
] as const;
export type CampaignSource = (typeof CAMPAIGN_SOURCES)[number];

const MEDIUM = /^[a-z0-9_]{1,40}$/;
const SLUG = /^[a-z0-9_-]{1,60}$/;

export interface CampaignTags {
  source: CampaignSource | null;
  medium: string | null;
  campaign: string | null;
  content: string | null;
  term: string | null;
}

export interface CampaignParse {
  tags: CampaignTags;
  /** Keys whose values were present but rejected. Names only, never the values. */
  rejected: string[];
}

type ParamSource = { get(name: string): string | null };

function clean(value: string | null, pattern: RegExp): { value: string | null; rejected: boolean } {
  if (value === null || value === '') return { value: null, rejected: false };
  const normalized = value.trim().toLowerCase();
  return pattern.test(normalized) ? { value: normalized, rejected: false } : { value: null, rejected: true };
}

/** Reads utm_* parameters from a URL or URLSearchParams-like source. Only the five documented keys are read. */
export function parseCampaign(params: ParamSource): CampaignParse {
  const rejected: string[] = [];
  const source = params.get('utm_source');
  let sourceTag: CampaignSource | null = null;
  if (source !== null && source !== '') {
    const normalized = source.trim().toLowerCase();
    if ((CAMPAIGN_SOURCES as readonly string[]).includes(normalized)) sourceTag = normalized as CampaignSource;
    else rejected.push('utm_source');
  }
  const medium = clean(params.get('utm_medium'), MEDIUM);
  const campaign = clean(params.get('utm_campaign'), SLUG);
  const content = clean(params.get('utm_content'), SLUG);
  const term = clean(params.get('utm_term'), SLUG);
  if (medium.rejected) rejected.push('utm_medium');
  if (campaign.rejected) rejected.push('utm_campaign');
  if (content.rejected) rejected.push('utm_content');
  if (term.rejected) rejected.push('utm_term');
  return {
    tags: { source: sourceTag, medium: medium.value, campaign: campaign.value, content: content.value, term: term.value },
    rejected,
  };
}

/** Parses from a full URL string. An unparseable URL yields no campaign, never an error. */
export function parseCampaignFromUrl(raw: string): CampaignParse {
  try {
    return parseCampaign(new URL(raw).searchParams);
  } catch {
    return { tags: { source: null, medium: null, campaign: null, content: null, term: null }, rejected: [] };
  }
}
