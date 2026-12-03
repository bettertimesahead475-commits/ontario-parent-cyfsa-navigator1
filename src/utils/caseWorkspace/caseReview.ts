/**
 * Deterministic cross-document review of a case's saved points. No model call is made here.
 *
 * - Possible inconsistencies: points from two different documents on the same topic that
 *   describe the same matter in different words or dates. They are labelled for review and
 *   never presented as proven contradictions. Deeper contextual contradictions belong to the
 *   explicitly requested Final Case Assessment.
 * - Open items: matters that the documents themselves say are still to be done. A later
 *   document that does not mention a matter never makes it outstanding or resolved.
 */

export type ReviewKind =
  | "RIGHTS_CONCERN" | "PROCEDURAL_CONCERN" | "ALLEGATION" | "EVENT" | "PARTY" | "COURT_FILE_NUMBER"
  | "LEGAL_CHECK" | "DISPUTED_STATEMENT" | "EVIDENCE_GAP" | "EVIDENCE_TO_GATHER" | "QUESTION_FOR_LAWYER" | "SUGGESTED_ACTION";

export interface ReviewItem {
  id: string;
  kind: string;
  title: string;
  description: string;
  quote: string | null;
  verification: "VERBATIM_IN_DOCUMENT" | "ANALYZER_ASSERTION";
  date: string | null;
  location: { page: number | null; paragraph: number | null };
  suggestedAction?: string | null;
  documentId?: string | null;
  parentStatus?: ParentStatus | null;
}

export type ParentStatus = "completed" | "disputed" | "outstanding" | "not_applicable";
export const PARENT_STATUSES: ParentStatus[] = ["completed", "disputed", "outstanding", "not_applicable"];

export type ReviewTopic =
  | "dates" | "worker_statement" | "allegation" | "placement" | "court_order" | "supervision"
  | "visitation" | "assessment" | "promise" | "position_change" | "incident";

export const INCONSISTENCY_LABEL = "Possible inconsistency. Needs review against the documents.";
export const DATE_LABEL = "The documents give different dates for the same event. Needs review.";

export interface ReviewSide {
  itemId: string;
  documentId: string | null;
  documentName: string;
  page: number | null;
  paragraph: number | null;
  quote: string | null;
  text: string;
}

export interface PossibleInconsistency {
  key: string;
  topic: ReviewTopic;
  label: string;
  sides: [ReviewSide, ReviewSide];
}

export type OpenItemSource = "court_order" | "society_request" | "document_statement" | "analyzer_gap" | "analyzer_question" | "suggested_action";

export interface OpenItem {
  key: string;
  itemId: string;
  category: string;
  source: OpenItemSource;
  sourceLabel: string;
  text: string;
  documentName: string;
  page: number | null;
  paragraph: number | null;
  quote: string | null;
  dueDate: string | null;
  upcoming: boolean;
  parentStatus: ParentStatus | null;
}

const STOP = new Set(["the", "and", "that", "with", "from", "was", "were", "have", "has", "had", "for", "this", "not", "are", "but", "his", "her", "their", "she", "him", "they", "them", "about", "into", "said", "says", "will", "been", "being", "which", "who", "what", "when", "where"]);

function clean(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

function tokens(text: string): Set<string> {
  // Dates are removed before comparing wording, so the same event with a different date still matches.
  const withoutDates = text
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, " ")
    .replace(/\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},?\s+\d{4}\b/gi, " ")
    .replace(/\b\d+\b/g, " ");
  return new Set(withoutDates.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").split(" ").filter(w => w.length > 2 && !STOP.has(w)));
}

function similarity(a: string, b: string): number {
  const ta = tokens(a);
  const tb = tokens(b);
  if (ta.size === 0 || tb.size === 0) return 0;
  let shared = 0;
  for (const w of ta) if (tb.has(w)) shared++;
  return shared / (ta.size + tb.size - shared);
}

/** Stable short key so the same pair of points always gets the same id. */
function keyOf(parts: string[]): string {
  let h = 0x811c9dc5;
  for (const ch of parts.join("|")) { h ^= ch.charCodeAt(0); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, "0");
}

const TOPIC_RULES: [ReviewTopic, RegExp][] = [
  ["court_order", /\border\b|endorse|interim|temporary care|final order|section 1\d\d/i],
  ["supervision", /supervis/i],
  ["visitation", /visit|access|contact with|parenting time/i],
  ["placement", /placement|placed|apprehend|removal|foster|kinship|taken into|place of safety/i],
  ["assessment", /assess|evaluat|psycholog|parenting capacity/i],
  ["promise", /promis|commit|undertak|agreed to|will (provide|send|return|call|arrange)/i],
  ["position_change", /no longer|changed (its|their|the) position|previously|reversed|withdr/i],
  ["worker_statement", /worker|caseworker|society (said|says|states)|cas (said|says|states)/i],
  ["allegation", /allegation|alleged|concern|neglect|abuse|intoxicat|unsafe/i],
];

/**
 * Assigns a topic. Specific wording (orders, supervision, placement and so on) comes first, so a
 * disputed statement about a supervised visit is compared with other points about that visit.
 * Event points fall back to "dates"; allegation kinds fall back to "allegation".
 */
export function topicOf(item: ReviewItem): ReviewTopic | null {
  const text = `${item.title} ${item.description}`;
  for (const [topic, rule] of TOPIC_RULES) {
    if (topic === "worker_statement" || topic === "allegation") continue;
    if (rule.test(text)) return topic;
  }
  if (item.kind === "EVENT") return "dates";
  if (item.kind === "ALLEGATION" || item.kind === "DISPUTED_STATEMENT") return "allegation";
  for (const [topic, rule] of TOPIC_RULES) if ((topic === "worker_statement" || topic === "allegation") && rule.test(text)) return topic;
  return null;
}

function sideOf(item: ReviewItem, names: Map<string, string>): ReviewSide {
  const documentId = item.documentId ?? null;
  return {
    itemId: item.id,
    documentId,
    documentName: (documentId && names.get(documentId)) || "Document",
    page: item.location?.page ?? null,
    paragraph: item.location?.paragraph ?? null,
    quote: item.verification === "VERBATIM_IN_DOCUMENT" ? clean(item.quote) || null : null,
    text: clean(item.description) || clean(item.title),
  };
}

const SIMILAR_ENOUGH = 0.4;
const SIMILAR_FOR_DATES = 0.5;

const NOT_A_PERSON = new Set([
  "The", "This", "That", "These", "Those", "Court", "Worker", "Society", "Agency", "Parent", "Mother", "Father",
  "Child", "Children", "Respondent", "Applicant", "Judge", "Justice", "Ontario", "Family", "Affidavit", "Order",
  "CAS", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday", "January", "February", "March",
  "April", "May", "June", "July", "August", "September", "October", "November", "December", "Page", "Paragraph", "Section",
]);

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

/** Named people and child labels (e.g. "Child A", "Joseph") mentioned in a point. */
export function peopleIn(text: string): Set<string> {
  const found = new Set<string>();
  for (const m of text.matchAll(/\bChild\s+([A-Z])\b/g)) found.add(`child ${m[1].toLowerCase()}`);
  for (const m of text.matchAll(/\b[A-Z][a-z]{2,}\b/g)) {
    if (!NOT_A_PERSON.has(m[0])) found.add(m[0].toLowerCase());
  }
  return found;
}

/** A date stated in the point, as YYYY-MM-DD when it is unambiguous; otherwise null. */
export function isoDateIn(text: string): string | null {
  const iso = /\b(\d{4})-(\d{2})-(\d{2})\b/.exec(text);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const named = /\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2}),?\s+(\d{4})\b/i.exec(text);
  if (named) {
    const month = String(MONTHS.indexOf(named[1].toLowerCase()) + 1).padStart(2, "0");
    return `${named[3]}-${month}-${named[2].padStart(2, "0")}`;
  }
  return null;
}

function sharesPerson(a: Set<string>, b: Set<string>): boolean {
  for (const p of a) if (b.has(p)) return true;
  return false;
}

/** Compares points from different documents. Only pairs on the same topic with overlapping wording are compared. */
export function detectPossibleInconsistencies(items: ReviewItem[], documentNames: Map<string, string>): PossibleInconsistency[] {
  const topical = items
    .map(item => ({ item, topic: topicOf(item) }))
    .filter((x): x is { item: ReviewItem; topic: ReviewTopic } => x.topic !== null && !!x.item.documentId);
  const found: PossibleInconsistency[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < topical.length; i++) {
    for (let j = i + 1; j < topical.length; j++) {
      const a = topical[i];
      const b = topical[j];
      const bothEvents = a.item.kind === "EVENT" && b.item.kind === "EVENT";
      if (a.item.documentId === b.item.documentId) continue;
      if (!bothEvents && a.topic !== b.topic) continue;
      const aText = `${a.item.title} ${a.item.description}`;
      const bText = `${b.item.title} ${b.item.description}`;
      const sim = similarity(aText, bText);
      if (sim < SIMILAR_ENOUGH) continue;

      // Same person: when both points name people, they must name at least one common person.
      // Two statements about different people, or different children, are not compared.
      // Names come from the description only: titles are headings and capitalise ordinary words.
      const aPeople = peopleIn(clean(a.item.description));
      const bPeople = peopleIn(clean(b.item.description));
      if (aPeople.size > 0 && bPeople.size > 0 && !sharesPerson(aPeople, bPeople)) continue;
      // With no names on one side, the wording must be close before the points are compared.
      if (aPeople.size === 0 || bPeople.size === 0) { if (sim < 0.6) continue; }

      const [first, second] = [sideOf(a.item, documentNames), sideOf(b.item, documentNames)];
      const topic: ReviewTopic = bothEvents ? "dates" : a.topic;

      if (bothEvents) {
        // Same event, different stated dates. Needs a closer match, and both dates present.
        if (sim < SIMILAR_FOR_DATES) continue;
        const aDate = clean(a.item.date) || isoDateIn(aText);
        const bDate = clean(b.item.date) || isoDateIn(bText);
        if (!aDate || !bDate || aDate === bDate) continue;
        const key = keyOf([topic, first.itemId, second.itemId].sort((p, q) => p.localeCompare(q)));
        if (seen.has(key)) continue;
        seen.add(key);
        found.push({ key, topic, label: DATE_LABEL, sides: [first, second] });
        continue;
      }

      const sameWording = clean(a.item.quote) !== "" && clean(a.item.quote) === clean(b.item.quote);
      if (sameWording) continue; // identical verbatim wording: the documents agree on this point
      const key = keyOf([topic, first.itemId, second.itemId].sort((p, q) => p.localeCompare(q)));
      if (seen.has(key)) continue;
      seen.add(key);
      found.push({ key, topic, label: INCONSISTENCY_LABEL, sides: [first, second] });
    }
  }
  return found.sort((x, y) => x.key.localeCompare(y.key));
}

const DUE_WORDS = /\bdue\b|deadline|by (january|february|march|april|may|june|july|august|september|october|november|december)|before \d{4}-\d{2}-\d{2}|on or before/i;

function sourceOf(item: ReviewItem): { source: OpenItemSource; label: string } | null {
  const text = `${item.title} ${item.description}`;
  if (item.kind === "EVIDENCE_GAP") return { source: "analyzer_gap", label: "Analyzer: appears to be missing" };
  if (item.kind === "EVIDENCE_TO_GATHER") return { source: "analyzer_gap", label: "Analyzer: records to gather" };
  if (item.kind === "QUESTION_FOR_LAWYER") return { source: "analyzer_question", label: "Question for your lawyer" };
  if (item.kind === "SUGGESTED_ACTION") return { source: "suggested_action", label: "Suggested action (not a court requirement)" };
  if (topicOf(item) === "court_order" && /\bshall\b|must|ordered|requires?\b|required to/i.test(text)) {
    return { source: "court_order", label: "Court-ordered requirement" };
  }
  if (/disclos|produc|provid|requested .*(records|notes|file)/i.test(text) && /\brequest|asked|requir/i.test(text)) {
    const society = /\bcas\b|society|worker|agency/i.test(text);
    return society
      ? { source: "society_request", label: "Society request (not a court order)" }
      : { source: "document_statement", label: "Requested in a document" };
  }
  if (topicOf(item) === "promise") return { source: "document_statement", label: "Commitment stated in a document" };
  if (topicOf(item) === "assessment" && /pending|awaiting|to be completed|will be completed|not yet/i.test(text)) {
    return { source: "document_statement", label: "Assessment still awaited" };
  }
  return null;
}

/**
 * Open items come only from matters a document states. Nothing is added because a later document
 * is silent. `today` is passed in so results are deterministic.
 */
export function deriveOpenItems(items: ReviewItem[], documentNames: Map<string, string>, today: string): OpenItem[] {
  const out: OpenItem[] = [];
  for (const item of items) {
    const src = sourceOf(item);
    if (!src) continue;
    const text = clean(item.description) || clean(item.title);
    const dateMatch = DUE_WORDS.test(text) ? (/\d{4}-\d{2}-\d{2}/.exec(text)?.[0] ?? clean(item.date) ?? null) : null;
    const due = dateMatch || null;
    const upcoming = !!due && /^\d{4}-\d{2}-\d{2}$/.test(due) && due >= today;
    out.push({
      key: keyOf([item.id, src.source]),
      itemId: item.id,
      category: src.source,
      source: src.source,
      sourceLabel: src.label,
      text,
      documentName: (item.documentId && documentNames.get(item.documentId)) || "Document",
      page: item.location?.page ?? null,
      paragraph: item.location?.paragraph ?? null,
      quote: item.verification === "VERBATIM_IN_DOCUMENT" ? clean(item.quote) || null : null,
      dueDate: due,
      upcoming,
      parentStatus: item.parentStatus ?? null,
    });
  }
  return out.sort((x, y) => x.key.localeCompare(y.key));
}
