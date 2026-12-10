/**
 * Turn routing: decides what kind of question this is and which model tier should answer it.
 * Routing only picks the model and the context to load. It never produces answer text.
 */
import type { ModelSpec, ModelTier, ProviderId, TurnDomain } from './types';

export interface TurnClassification {
  readonly domain: TurnDomain;
  readonly tier: ModelTier;
  /** 0..1. Higher means more steps, documents or comparisons are involved. */
  readonly complexity: number;
  /** Deadlines, removals, consent, appeals and similar: an answer here can change what a parent does in court. */
  readonly highConsequence: boolean;
  /** Load verified legal sources and run citation verification. */
  readonly verify: boolean;
  readonly reasons: readonly string[];
}

const LEGAL_TERMS = new RegExp([
  String.raw`\bcas\b`, String.raw`children'?s aid`, String.raw`\bsociety\b`, String.raw`child protection`, String.raw`\bcyfsa\b`,
  String.raw`family law rules?`, String.raw`\bflr\b`, String.raw`\bcourt\b`, String.raw`\bjudge\b`, String.raw`\bjustice\b`,
  String.raw`\blawyer\b`, String.raw`\bcounsel\b`, String.raw`legal aid`, String.raw`duty counsel`, String.raw`\bocl\b`,
  String.raw`affidavit`, String.raw`apprehen`, String.raw`\bremov(?:e|ed|al)\b.*\b(?:child|kids?|son|daughter|baby)`,
  String.raw`\bmotion\b`, String.raw`\bhearing\b`, String.raw`disclosure`, String.raw`\bworker\b`, String.raw`plan of care`,
  String.raw`supervision order`, String.raw`extended society care`, String.raw`interim society care`, String.raw`crown ward`,
  String.raw`kinship`, String.raw`\bcustody\b`, String.raw`\baccess\b.*\b(?:child|visit|order)`, String.raw`\bvisits?\b`,
  String.raw`\bappeal\b`, String.raw`\bcharter\b`, String.raw`my rights`, String.raw`\bsection\s*\d+`, String.raw`\bs\.\s*\d+`,
  String.raw`\brule\s*\d+`, String.raw`\bform\s*\d+[a-z]?\b`, String.raw`safety plan`, String.raw`protection application`,
  String.raw`case conference`, String.raw`settlement conference`, String.raw`\btrial\b`, String.raw`ombudsman`, String.raw`complaint`,
  String.raw`\bfirst nations?\b`, String.raw`\bindigenous\b`, String.raw`\binuit\b`, String.raw`\bm[eé]tis\b`, String.raw`band representative`,
  String.raw`summary judgment`, String.raw`status review`, String.raw`need of protection`, String.raw`best interests? of (?:the|a|my) child`,
  String.raw`child welfare`, String.raw`\b(?:five|5)[- ]day (?:rule|limit|period|hold|deadline|timeline|requirement)s?\b`, String.raw`place of safety`, String.raw`protection order`, String.raw`parental rights`, String.raw`\blegal(?:ly)?\b`, String.raw`\blaw\b`, String.raw`\bfoster\b`, String.raw`\badoption\b`, String.raw`consent order`,
].join('|'), 'i');

/** A bare "five-day window" may be a child-protection deadline, so it gets the legal safeguards unless the message says otherwise. */
const FIVE_DAY_WINDOW = /\b(?:five|5)[- ]day window\b/i;
/** Clear everyday context for the window: travel, shopping, deliveries, meals, school. */
const EVERYDAY_WINDOW = /\b(?:trip|travel\w*|vacation|itinerary|flights?|hotel|tour|sightseeing|activities|things to do|shipments?|shipping|deliver(?:y|ies)|packages?|parcels?|refunds?|return (?:shipment|policy|label|window)|returns? policy|exchange|store|shop(?:ping)?|purchase|warranty|meals?|recipes?|diet|workouts?|weather|forecast|school (?:starts|year|break)|camp|plan(?:ning)?(?! of care))\b/i;

const CASE_TERMS = new RegExp([
  String.raw`\bmy (?:case|file|documents?|upload|report|affidavit|timeline|matter)\b`, String.raw`\b(?:the|this|that) (?:affidavit|report|document|letter|note|transcript|order|disclosure)\b`,
  String.raw`\buploaded\b`, String.raw`\bin (?:the|my) (?:file|documents?|report)\b`, String.raw`\bwhat does (?:it|the document|the report) say\b`,
  String.raw`\bcontradict`, String.raw`\binconsisten`, String.raw`\btimeline\b`, String.raw`\bchronolog`, String.raw`\bpage \d+\b`,
  String.raw`\bparagraph \d+\b`, String.raw`\bthe worker (?:said|wrote|claims)\b`, String.raw`\bmy analysis\b`, String.raw`\bforensic\b`,
].join('|'), 'i');

const COMPLEX_TERMS = /\b(?:compare|contradict\w*|inconsisten\w*|all (?:of )?(?:the|my) documents|every document|timeline|chronolog\w*|strategy|cross[- ]examin\w*|prepare me|step[- ]by[- ]step|explain why|weakness\w*|strength\w*|evidence|prove|disprove|what should i do|options)\b/gi;
const CONSEQUENCE_TERMS = /\b(?:deadline|tomorrow|today|this week|within \d+ days|apprehen\w*|removed?|removal|appeal|consent|sign(?:ing)?|plan of care|summary judgment|extended society care|adoption|warrant|police|served|default|no[- ]show|trial)\b/i;
const FOLLOW_UP = /(?:^(?:and|but|so|ok(?:ay)?|what about|how about|why|really|then what|what if|can you|could you|tell me more|explain|go on|more)\b)|(?:\b(?:that|this|it|they|them|those)\b)/i;

export function classifyTurn(input: {
  text: string;
  previousDomain?: TurnDomain | null;
  caseSelected: boolean;
  /** The parent shared case documents with this message: it is about the case. */
  documentsShared?: boolean;
}): TurnClassification {
  const text = input.text.trim();
  const reasons: string[] = [];
  let domain: TurnDomain = 'general';
  const legal = LEGAL_TERMS.test(text) || (FIVE_DAY_WINDOW.test(text) && !EVERYDAY_WINDOW.test(text));
  const caseRef = CASE_TERMS.test(text);
  if (caseRef && input.caseSelected) { domain = 'case'; reasons.push('case_reference'); }
  else if (legal || caseRef) { domain = 'legal'; reasons.push(legal ? 'legal_terms' : 'case_reference_without_case'); }
  else if (input.previousDomain && input.previousDomain !== 'general' && text.length < 220 && FOLLOW_UP.test(text)) {
    domain = input.previousDomain;
    reasons.push('follow_up');
  }
  if (domain === 'legal' && input.caseSelected && /\b(?:my|me|i|our)\b/i.test(text)) { domain = 'case'; reasons.push('personal_with_case'); }
  if (domain === 'general' && input.caseSelected && input.documentsShared) { domain = 'case'; reasons.push('shared_documents'); }

  const complexHits = (text.match(COMPLEX_TERMS) ?? []).length;
  const questions = (text.match(/\?/g) ?? []).length;
  const complexity = Math.min(1, complexHits * 0.2 + Math.max(0, questions - 1) * 0.1 + Math.min(text.length, 2000) / 4000);
  const highConsequence = domain !== 'general' && CONSEQUENCE_TERMS.test(text);
  if (highConsequence) reasons.push('high_consequence');

  let tier: ModelTier = 'fast';
  if (domain === 'general') tier = complexity >= 0.5 ? 'standard' : 'fast';
  else if (domain === 'legal') tier = complexity >= 0.5 || highConsequence ? 'deep' : 'standard';
  else tier = 'deep';
  return { domain, tier, complexity, highConsequence, verify: domain !== 'general', reasons };
}

/** Allowed model id shape: letters, digits, dots, dashes and colons, as used by all three providers. */
const MODEL_ID = /^[a-z0-9][a-z0-9.:\-]{1,80}$/i;

export type RouteCatalog = Record<ModelTier, readonly ModelSpec[]>;

/**
 * Default routes. Anthropic ids are the repository's approved analyzer models. Gemini ids are the ones the
 * repository already uses for OCR. OpenAI has no default: it is used only when the owner configures a model id.
 */
export const DEFAULT_ROUTES: RouteCatalog = {
  fast: [
    { provider: 'anthropic', model: 'claude-haiku-5-5', tier: 'fast' },
    { provider: 'gemini', model: 'gemini-2.5-flash', tier: 'fast' },
  ],
  standard: [
    { provider: 'anthropic', model: 'claude-sonnet-5', tier: 'standard' },
    { provider: 'gemini', model: 'gemini-2.5-flash', tier: 'standard' },
  ],
  deep: [
    { provider: 'anthropic', model: 'claude-opus-5', tier: 'deep' },
    { provider: 'anthropic', model: 'claude-sonnet-5', tier: 'deep' },
  ],
};

/** Parses "anthropic:claude-sonnet-5,openai:gpt-x" into specs. Invalid entries are dropped, never guessed. */
export function parseRouteList(raw: string | undefined, tier: ModelTier): ModelSpec[] | null {
  if (!raw || !raw.trim()) return null;
  const out: ModelSpec[] = [];
  for (const entry of raw.split(',')) {
    const idx = entry.indexOf(':');
    if (idx < 0) continue;
    const provider = entry.slice(0, idx).trim().toLowerCase() as ProviderId;
    const model = entry.slice(idx + 1).trim();
    if (!['anthropic', 'openai', 'gemini'].includes(provider) || !MODEL_ID.test(model)) continue;
    out.push({ provider, model, tier });
  }
  return out.length ? out : null;
}

export function routeCatalogFromEnv(env: Partial<Record<'NAVIGATOR_ROUTES_FAST' | 'NAVIGATOR_ROUTES_STANDARD' | 'NAVIGATOR_ROUTES_DEEP', string>>): RouteCatalog {
  return {
    fast: parseRouteList(env.NAVIGATOR_ROUTES_FAST, 'fast') ?? DEFAULT_ROUTES.fast,
    standard: parseRouteList(env.NAVIGATOR_ROUTES_STANDARD, 'standard') ?? DEFAULT_ROUTES.standard,
    deep: parseRouteList(env.NAVIGATOR_ROUTES_DEEP, 'deep') ?? DEFAULT_ROUTES.deep,
  };
}

/**
 * Ordered candidates for a tier: that tier's routes first, then cheaper tiers as a degraded fallback, limited to
 * providers that have a key. Duplicates are removed.
 */
export function candidatesFor(tier: ModelTier, catalog: RouteCatalog, available: ReadonlySet<ProviderId>): ModelSpec[] {
  const order: ModelTier[] = tier === 'deep' ? ['deep', 'standard'] : tier === 'standard' ? ['standard', 'fast'] : ['fast', 'standard'];
  const seen = new Set<string>();
  const out: ModelSpec[] = [];
  for (const t of order) {
    for (const spec of catalog[t]) {
      const key = spec.provider + ':' + spec.model;
      if (!available.has(spec.provider) || seen.has(key)) continue;
      seen.add(key);
      out.push({ ...spec, tier });
    }
  }
  return out;
}
