/**
 * Offline validation of a legal knowledge-base corpus, and a dry-run ingestion plan. Pure: nothing is written.
 *
 * Fail-closed: any issue makes `ok` false. A caller must not load a corpus that reports issues.
 * Authority comes only from the official-domain allow-list (passed in), never from a field in the corpus.
 * Text is treated as data: it is hashed and length-checked, never executed or interpreted.
 */

export interface KbSectionInput {
  section_id: string;
  authority_id: string;
  section_number: string;
  title: string;
  tier?: string;
  hierarchy_level?: number;
  effective_date: string;
  superseded_date?: string | null;
  source_url: string;
  text: string;
  keywords?: unknown;
  cross_references?: unknown;
  content_hash?: string;
}

export interface KbAuthorityInput {
  id: string;
  title: string;
  source_url: string;
  effective_date?: string | null;
  repeal_date?: string | null;
  verification_status?: string;
}

export interface KbCorpusInput {
  corpus_version: string;
  sections: KbSectionInput[];
}

export interface KbIssue {
  code: string;
  subject: string;
}

export const KB_TEXT_MAX_CHARS = 50_000;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function validIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !ISO_DATE.test(value)) return false;
  const t = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === value;
}

export async function validateKbCorpus(input: {
  corpus: KbCorpusInput;
  authorities: KbAuthorityInput[];
  isAllowedUrl: (url: string) => boolean;
  sha256Hex: (text: string) => Promise<string>;
}): Promise<{ ok: boolean; issues: KbIssue[]; sectionCount: number; authorityCount: number }> {
  const issues: KbIssue[] = [];
  const { corpus, authorities, isAllowedUrl, sha256Hex } = input;
  if (!corpus || typeof corpus.corpus_version !== 'string' || corpus.corpus_version.trim() === '') {
    issues.push({ code: 'CORPUS_VERSION_MISSING', subject: 'corpus' });
  }
  if (!Array.isArray(corpus?.sections) || corpus.sections.length === 0) {
    issues.push({ code: 'NO_SECTIONS', subject: 'corpus' });
    return { ok: false, issues, sectionCount: 0, authorityCount: authorities.length };
  }

  const authorityIds = new Set<string>();
  for (const a of authorities) {
    if (authorityIds.has(a.id)) issues.push({ code: 'DUPLICATE_AUTHORITY', subject: a.id });
    authorityIds.add(a.id);
    if (!isAllowedUrl(a.source_url)) issues.push({ code: 'AUTHORITY_URL_NOT_OFFICIAL', subject: a.id });
    if (!validIsoDate(a.effective_date ?? null) && a.effective_date !== null && a.effective_date !== undefined) {
      issues.push({ code: 'BAD_DATE', subject: `authority:${a.id}` });
    }
  }

  const sectionIds = new Set<string>();
  for (const s of corpus.sections) {
    const subject = `section:${s.section_id}`;
    if (typeof s.section_id !== 'string' || s.section_id.trim() === '') issues.push({ code: 'SECTION_ID_MISSING', subject });
    if (sectionIds.has(s.section_id)) issues.push({ code: 'DUPLICATE_SECTION', subject });
    sectionIds.add(s.section_id);
    if (!authorityIds.has(s.authority_id)) issues.push({ code: 'UNKNOWN_AUTHORITY', subject });
    if (typeof s.section_number !== 'string' || s.section_number.trim() === '') issues.push({ code: 'SECTION_NUMBER_MISSING', subject });
    if (typeof s.title !== 'string' || s.title.trim() === '') issues.push({ code: 'TITLE_MISSING', subject });
    if (!validIsoDate(s.effective_date)) issues.push({ code: 'BAD_DATE', subject });
    if (s.superseded_date !== null && s.superseded_date !== undefined) {
      if (!validIsoDate(s.superseded_date)) issues.push({ code: 'BAD_DATE', subject });
      else if (validIsoDate(s.effective_date) && s.superseded_date < s.effective_date) issues.push({ code: 'SUPERSEDED_BEFORE_EFFECTIVE', subject });
    }
    if (typeof s.text !== 'string' || s.text.trim() === '') issues.push({ code: 'TEXT_EMPTY', subject });
    else if (s.text.length > KB_TEXT_MAX_CHARS) issues.push({ code: 'TEXT_TOO_LONG', subject });
    if (!isAllowedUrl(s.source_url)) issues.push({ code: 'SECTION_URL_NOT_OFFICIAL', subject });
    if (!Array.isArray(s.keywords) || !s.keywords.every(k => typeof k === 'string')) issues.push({ code: 'KEYWORDS_INVALID', subject });
    if (!Array.isArray(s.cross_references) || !s.cross_references.every(k => typeof k === 'string')) issues.push({ code: 'CROSS_REFERENCES_INVALID', subject });
    if (s.content_hash !== undefined && typeof s.text === 'string' && s.content_hash !== (await sha256Hex(s.text))) {
      issues.push({ code: 'HASH_MISMATCH', subject });
    }
  }
  return { ok: issues.length === 0, issues, sectionCount: corpus.sections.length, authorityCount: authorities.length };
}

/** What a load would do, without writing: new sections, sections already present, and any issues that block it. */
export function planKbIngestion(corpus: KbCorpusInput, existingSectionIds: ReadonlySet<string>, validation: { ok: boolean }) {
  const toInsert = corpus.sections.filter(s => !existingSectionIds.has(s.section_id)).map(s => s.section_id);
  const skipped = corpus.sections.filter(s => existingSectionIds.has(s.section_id)).map(s => s.section_id);
  return { wouldWrite: validation.ok, insert: toInsert.length, skipExisting: skipped.length, dryRun: true as const };
}
