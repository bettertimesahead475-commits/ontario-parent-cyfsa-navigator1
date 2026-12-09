// TypeScript port of the retrieval and citation logic in legal-intelligence-engine/src/kb/store.py
// (search) and src/kb/citation_verifier.py. These are pure functions over section rows.
// On Cloudflare the rows come from D1 (SQL join of sections and authorities); this module does not
// touch a database. Behaviour is pinned by fixtures/retrieval.golden.json, exported from the Python engine.
// Score ties are broken by input order (stable sort), so the D1 query must return rows in a fixed order,
// for example ORDER BY rowid, to match the Python engine.

export interface SourceProvenance {
  schema_version: 1;
  text_kind: 'editorial_summary';
  retrieved_on: string;
  applicable_from: string;
  applicable_through: string;
  consolidation_source_url: string;
  verified_effective_date: string | null;
  verified_effective_date_url: string | null;
  effective_date_scope: 'original_provision_commencement' | 'first_hearing_row_only' | 'unverified';
  notes: string;
}

export const REVIEWED_TEMPORAL_CORPUS = 'ontario-reviewed-temporal-2026-12-07-v2';

export interface SectionRow {
  section_id: string;
  authority_id: string;
  section_number: string;
  title: string;
  tier: string;
  hierarchy_level: number;
  effective_date: string;
  superseded_date: string | null;
  source_url: string;
  text: string;
  keywords: string[];
  cross_references: string[];
  content_hash: string;
  corpus_version: string;
  provenance?: SourceProvenance;
  authority_title: string;
  short_name: string;
  citation: string;
  jurisdiction: string;
}

export interface ScoredSection extends SectionRow {
  retrieval_score?: number;
}

export interface LegalCitationResult {
  section_id: string;
  authority_name: string;
  section_number: string;
  title: string;
  tier: string;
  hierarchy_level: number;
  effective_date: string | null;
  superseded_date: string | null;
  source_url: string;
  source_provenance?: SourceProvenance;
  verified: true;
  historical_note: string | null;
  relevance_explanation: string;
}

/** Python: re.findall(r"[a-z0-9]+", text.lower()) */
export function tokenize(text: string): string[] {
  return text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
}

/** Python round(x, 3) for the scores that are compared; half-even tie handling is not reproduced exactly. */
const round3 = (x: number): number => Math.round(x * 1000) / 1000;

function normalizedProvision(number: string): string {
  return number.toLowerCase().replace(/^rule\s*/i, "").replace(/\s+/g, "");
}

function authorityProvision(row: SectionRow): string {
  return row.source_url.replace(/\/$/, "") + "#" + normalizedProvision(row.section_number);
}

function isDatedFor(row: SectionRow, day: string): boolean {
  if (row.superseded_date && row.superseded_date <= day) return false;
  return row.provenance
    ? row.provenance.applicable_from <= day && day <= row.provenance.applicable_through
    : row.effective_date <= day;
}

/** Prefer the provenance-backed version over an undated duplicate from the same authority. */
export function eligibleSections(rows: readonly SectionRow[], day: string | null): SectionRow[] {
  const managed = new Map<string, SectionRow>();
  for (const row of rows) {
    if (!row.provenance || !(day ? isDatedFor(row, day) : row.superseded_date === null)) continue;
    const key = authorityProvision(row);
    const existing = managed.get(key);
    if (!existing || existing.provenance!.applicable_from < row.provenance.applicable_from) managed.set(key, row);
  }
  const managedKeys = new Set(rows.filter(row => row.provenance).map(authorityProvision));
  return rows.filter(row => {
    const key = authorityProvision(row);
    if (managedKeys.has(key)) return managed.get(key) === row;
    return day ? isDatedFor(row, day) : row.superseded_date === null;
  });
}

/**
 * Hybrid retrieval: exact section-number boost + keyword overlap + TF-IDF, with historical date
 * filtering and a hierarchy tie-breaker. Mirrors LegalKnowledgeStore.search().
 */
export function searchSections(
  rows: readonly SectionRow[],
  query: string,
  asOfDate: string | null = null,
  topK = 5,
): ScoredSection[] {
  const queryTokens = tokenize(query);

  const candidates = eligibleSections(rows, asOfDate);
  if (candidates.length === 0) return [];

  const docTokensList: string[][] = [];
  const df = new Map<string, number>();
  for (const c of candidates) {
    const kws = c.keywords.join(" ");
    const tokens = tokenize(`${c.section_number} ${c.title} ${kws} ${c.text}`);
    docTokensList.push(tokens);
    for (const t of new Set(tokens)) df.set(t, (df.get(t) ?? 0) + 1);
  }

  const nDocs = candidates.length;
  const qLower = query.toLowerCase();
  const qNoSpace = qLower.replace(/ /g, "");
  const scored: Array<{ score: number; row: ScoredSection }> = [];

  candidates.forEach((c, idx) => {
    const tokens = docTokensList[idx];
    if (tokens.length === 0) return;

    const tf = new Map<string, number>();
    for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1);

    let score = 0;
    for (const qt of queryTokens) {
      const count = tf.get(qt);
      if (count !== undefined) {
        const tfw = 1 + Math.log(count);
        const idf = Math.log(1 + nDocs / (1 + (df.get(qt) ?? 0)));
        score += tfw * idf;
      }
    }

    const secNorm = c.section_number.toLowerCase().replace(/ /g, "");
    if (secNorm && qNoSpace.includes(secNorm)) score += 12.0;

    for (const kw of c.keywords) {
      if (qLower.includes(kw.toLowerCase())) score += 3.5;
    }

    if (score > 0) {
      score += Math.max(0, (9 - c.hierarchy_level) * 0.15);
      const row: ScoredSection = { ...c, retrieval_score: round3(score) };
      scored.push({ score, row });
    }
  });

  // Stable descending sort, matching Python's sort(reverse=True) on equal keys.
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, topK).map((s) => s.row);
}

export function getSection(rows: readonly SectionRow[], sectionId: string): SectionRow | null {
  return rows.find((r) => r.section_id === sectionId) ?? null;
}

/** Mirrors CitationVerifier.verify_sections(): builds citation records for sections found in the KB. */
export function verifySections(
  rows: readonly SectionRow[],
  retrieved: ReadonlyArray<{ section_id: string }>,
  asOfDate: string | null = null,
): LegalCitationResult[] {
  const out: LegalCitationResult[] = [];
  const eligible = new Map(eligibleSections(rows, asOfDate).map(row => [row.section_id, row]));
  for (const sec of retrieved) {
    const db = eligible.get(sec.section_id);
    if (!db) continue;
    let histNote: string | null = null;
    if (db.provenance) {
      histNote = "Editorial summary, not statutory wording. Consolidation reviewed from "
        + db.provenance.applicable_from + " through " + db.provenance.applicable_through
        + "; no historical applicability inferred outside that period.";
    } else if (db.superseded_date) {
      histNote = `Historical/repealed provision (superseded ${db.superseded_date}).`;
    } else if (asOfDate && db.effective_date > asOfDate) {
      histNote = `Not yet in force on ${asOfDate} (effective ${db.effective_date}).`;
    }
    out.push({
      section_id: db.section_id,
      authority_name: db.authority_title,
      section_number: db.section_number,
      title: db.title,
      tier: db.tier,
      hierarchy_level: db.hierarchy_level,
      effective_date: db.provenance
        ? (db.provenance.effective_date_scope === 'original_provision_commencement' ? db.provenance.verified_effective_date : null)
        : db.effective_date,
      ...(db.provenance ? { source_provenance: db.provenance } : {}),
      superseded_date: db.superseded_date,
      source_url: db.source_url,
      verified: true,
      historical_note: histNote,
      relevance_explanation: `Retrieved from authoritative ${db.short_name} (${db.citation}).`,
    });
  }
  return out;
}

const CYFSA_SEC_RE =
  /\b(?:CYFSA|Child,\s*Youth\s*and\s*Family\s*Services\s*Act)\s*(?:(?:,\s*)?s\.?|section)\s*(\d+(?:\.\d+)?(?:\s*\([a-z0-9]+\))*)/gi;
const RULE_RE = /\bRule\s*(\d+(?:\.\d+)?(?:\s*\([a-z0-9]+\))*)/gi;
const CASE_CIT_RE = /\b(\d{4}\s+(?:SCC|ONCA|ONSC|ONCJ)\s+\d+|\[\d{4}\]\s+\d+\s+S\.C\.R\.\s+\d+)\b/g;

/** Sorts in code-point order, matching Python's sorted(). localeCompare would give a different order. */
function sortByCodeUnit(values: Iterable<string>): string[] {
  return [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Mirrors CitationVerifier.check_user_or_draft_citations(). Returns sorted, de-duplicated
 * verified and unverified lists.
 */
export function checkCitations(
  text: string,
  rows: readonly SectionRow[],
  authorityCitations: readonly string[],
): { verified: string[]; unverified: string[] } {
  const verified: string[] = [];
  const unverified: string[] = [];

  const cyfsaNums = new Set(rows.filter(r => r.short_name.toLowerCase() === "cyfsa").map(r => normalizedProvision(r.section_number)));
  const ruleNums = new Set(rows.filter(r => r.short_name.toLowerCase() === "family law rules").map(r => normalizedProvision(r.section_number)));
  const covered = (known: Set<string>, reference: string) =>
    known.has(reference) || (!reference.includes("(") && [...known].some(n => n.startsWith(reference + "(")));
  // Python joins every authority citation with a space and tests substring membership.
  const knownCitations = authorityCitations.join(" ");

  for (const m of text.matchAll(CYFSA_SEC_RE)) {
    const raw = m[1].replace(/\s+/g, "");
    const secRef = raw.toLowerCase().replace(/ /g, "");
    const ok = covered(cyfsaNums, secRef);
    if (ok) verified.push(`CYFSA s. ${raw}`);
    else unverified.push(`CYFSA s. ${raw} [UNVERIFIED — not in current verified corpus]`);
  }

  for (const m of text.matchAll(RULE_RE)) {
    const raw = m[1].replace(/\s+/g, "");
    const ok = covered(ruleNums, normalizedProvision(raw));
    if (ok) verified.push(`Family Law Rules Rule ${raw}`);
    else unverified.push(`Rule ${raw} [UNVERIFIED — not in current verified corpus]`);
  }

  for (const m of text.matchAll(CASE_CIT_RE)) {
    const cit = m[1];
    if (knownCitations.includes(cit)) verified.push(cit);
    else unverified.push(`${cit} [UNVERIFIED — citation not verified in authoritative KB]`);
  }

  return {
    verified: sortByCodeUnit(new Set(verified)),
    unverified: sortByCodeUnit(new Set(unverified)),
  };
}
