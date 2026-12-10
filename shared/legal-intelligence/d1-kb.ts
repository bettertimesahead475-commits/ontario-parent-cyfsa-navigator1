/**
 * Cloudflare D1 access for the legal knowledge base and its learning queue.
 *
 * Port of LegalKnowledgeStore (read side) and LegalIngestion (learning queue) from
 * legal-intelligence-engine/src/kb/. Schema: d1/legal-kb/0001_init.sql.
 *
 * Rules kept from the Python engine:
 *  - rows are read ORDER BY rowid, so retrieval ties break the same way as the Python engine;
 *  - submissions are quarantined as pending_human_review and never written to sections;
 *  - promotion needs an allow-listed official source URL and rejects duplicate content.
 *
 * D1Like is the subset of the D1 binding API used here. Tests run the same code against node:sqlite.
 */
import { REVIEWED_TEMPORAL_CORPUS, type SectionRow, type SourceProvenance } from './retrieval';
import { isAuthoritativeUrl } from './ingestion';

export interface D1PreparedLike {
  bind(...values: unknown[]): D1PreparedLike;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  run(): Promise<unknown>;
}

export interface D1Like {
  prepare(sql: string): D1PreparedLike;
  /** Runs statements atomically, as one transaction. */
  batch(statements: D1PreparedLike[]): Promise<unknown[]>;
}

export interface LearningQueueItem {
  queue_id: number;
  submitted_at: string;
  submitted_by: string;
  authority_title: string;
  section_number: string;
  proposed_text: string;
  source_url: string;
  effective_date: string;
  status: string;
  review_notes: string | null;
}

export interface KnowledgeBase {
  rows: SectionRow[];
  authorityCitations: string[];
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function parseStringArray(json: unknown, field: string): string[] {
  if (typeof json !== 'string') throw new Error(`${field} is not stored as JSON text`);
  const value: unknown = JSON.parse(json);
  if (!Array.isArray(value) || !value.every((v) => typeof v === 'string')) throw new Error(`${field} must be a JSON string array`);
  return value as string[];
}

function dateOrFalse(v: unknown): v is string {
  if (typeof v !== 'string' || !ISO_DATE.test(v)) return false;
  const t = new Date(v + 'T00:00:00Z');
  return Number.isFinite(+t) && t.toISOString().slice(0, 10) === v;
}

function readTemporalProvenance(row: Record<string, unknown>): SourceProvenance | undefined {
  if (row.corpus_version !== REVIEWED_TEMPORAL_CORPUS) return undefined;
  if (typeof row.historical_applicability !== 'string') throw new Error('Missing temporal provenance');
  const p = JSON.parse(row.historical_applicability) as SourceProvenance;
  const official = (raw: unknown) => {
    if (typeof raw !== 'string') return false;
    try {
      const u = new URL(raw);
      return u.protocol === 'https:' && (u.hostname === 'www.ontario.ca' || u.hostname === 'ontario.ca')
        && !u.port && !u.username && !u.password;
    } catch { return false; }
  };
  if (!p || p.schema_version !== 1 || p.text_kind !== 'editorial_summary'
      || !dateOrFalse(p.retrieved_on) || !dateOrFalse(p.applicable_from) || !dateOrFalse(p.applicable_through)
      || p.applicable_from !== row.consolidation_date || p.applicable_from !== row.effective_date
      || p.applicable_from > p.applicable_through || p.applicable_through > p.retrieved_on
      || !official(p.consolidation_source_url) || p.consolidation_source_url !== row.source_url
      || p.verified_effective_date !== row.verified_effective_date || typeof p.notes !== 'string'
      || (p.verified_effective_date === null
        ? p.verified_effective_date_url !== null || p.effective_date_scope !== 'unverified'
        : !dateOrFalse(p.verified_effective_date) || p.verified_effective_date > p.applicable_from
          || !official(p.verified_effective_date_url)
          || !['original_provision_commencement', 'first_hearing_row_only'].includes(p.effective_date_scope))) {
    throw new Error('Invalid temporal provenance');
  }
  return p;
}

/** Loads the section rows (joined to their authority) and the authority citations, in insertion order. */
export async function loadKnowledgeBaseFromD1(
  db: D1Like,
  options?: { reviewedSnapshotSectionIds: readonly string[] },
): Promise<KnowledgeBase> {
  const ids = options?.reviewedSnapshotSectionIds;
  if (ids && ids.length === 0) return { rows: [], authorityCitations: [] };
  const statement = db.prepare(
      `SELECT s.section_id, s.authority_id, s.section_number, s.title, s.tier, s.hierarchy_level,
              s.effective_date, s.consolidation_date, s.verified_effective_date, s.historical_applicability, s.superseded_date, s.source_url, s.text, s.keywords_json,
              s.cross_references_json, s.content_hash, s.corpus_version,
              a.title AS authority_title, a.short_name, a.citation, a.jurisdiction
         FROM sections s JOIN authorities a ON a.id = s.authority_id
        ${ids ? `WHERE s.section_id IN (${ids.map(() => '?').join(', ')})
          AND s.consolidation_date = s.effective_date
          AND s.verified_effective_date IS NULL AND s.historical_applicability IS NULL
          AND a.verification_status = 'verified' AND a.source_reliability = 'official_government'
          AND a.repeal_date IS NULL AND a.source_url = s.source_url` : ''}
        ORDER BY s.rowid`,
  );
  const sectionRows = await (ids ? statement.bind(...ids) : statement).all<Record<string, unknown>>();

  const rows: SectionRow[] = sectionRows.results.map((r) => ({
    section_id: String(r.section_id),
    authority_id: String(r.authority_id),
    section_number: String(r.section_number),
    title: String(r.title),
    tier: String(r.tier),
    hierarchy_level: Number(r.hierarchy_level),
    effective_date: String(r.effective_date),
    superseded_date: r.superseded_date === null || r.superseded_date === undefined ? null : String(r.superseded_date),
    source_url: String(r.source_url),
    text: String(r.text),
    keywords: parseStringArray(r.keywords_json, 'keywords_json'),
    cross_references: parseStringArray(r.cross_references_json, 'cross_references_json'),
    content_hash: String(r.content_hash),
    corpus_version: String(r.corpus_version),
    ...(r.corpus_version === REVIEWED_TEMPORAL_CORPUS ? { provenance: readTemporalProvenance(r) } : {}),
    authority_title: String(r.authority_title),
    short_name: String(r.short_name),
    citation: String(r.citation),
    jurisdiction: String(r.jurisdiction),
  }));

  if (ids) return { rows, authorityCitations: [...new Set(rows.map((row) => row.citation))] };
  const citations = await db.prepare('SELECT citation FROM authorities ORDER BY rowid').all<{ citation: string }>();
  return { rows, authorityCitations: citations.results.map((c) => String(c.citation)) };
}

export interface SubmitInput {
  submittedBy: string;
  authorityTitle: string;
  sectionNumber: string;
  proposedText: string;
  sourceUrl: string;
  effectiveDate: string;
}

export interface SubmitResult {
  queue_id: number;
  status: 'pending_human_review';
  authoritative_domain: boolean;
}

function requireText(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string') throw new Error(`${field} must be a string`);
  const t = value.trim();
  if (!t) throw new Error(`${field} is required`);
  if (Array.from(t).length > max) throw new Error(`${field} is too long`);
  return t;
}

/** Quarantines a proposed update. Never writes to sections. */
export async function submitToLearningQueue(db: D1Like, input: SubmitInput, now: Date = new Date()): Promise<SubmitResult> {
  const submittedBy = requireText(input.submittedBy, 'submittedBy', 200);
  const authorityTitle = requireText(input.authorityTitle, 'authorityTitle', 300);
  const sectionNumber = requireText(input.sectionNumber, 'sectionNumber', 100);
  const proposedText = requireText(input.proposedText, 'proposedText', 20000);
  const sourceUrl = requireText(input.sourceUrl, 'sourceUrl', 2048);
  const effectiveDate = requireText(input.effectiveDate, 'effectiveDate', 10);
  if (!ISO_DATE.test(effectiveDate)) throw new Error('effectiveDate must be YYYY-MM-DD');

  const inserted = await db
    .prepare(
      `INSERT INTO learning_queue
         (submitted_at, submitted_by, authority_title, section_number, proposed_text, source_url, effective_date, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending_human_review')
       RETURNING queue_id`,
    )
    .bind(now.toISOString(), submittedBy, authorityTitle, sectionNumber, proposedText, sourceUrl, effectiveDate)
    .first<{ queue_id: number }>();
  if (!inserted) throw new Error('LEARNING_QUEUE_INSERT_FAILED');

  return { queue_id: Number(inserted.queue_id), status: 'pending_human_review', authoritative_domain: isAuthoritativeUrl(sourceUrl) };
}

export async function listLearningQueue(db: D1Like): Promise<LearningQueueItem[]> {
  const rows = await db.prepare('SELECT * FROM learning_queue ORDER BY queue_id DESC').all<LearningQueueItem>();
  return rows.results;
}

export interface PromoteInput {
  queueId: number;
  reviewer: string;
  sectionId: string;
  authorityId: string;
  title: string;
  tier: string;
  hierarchyLevel: number;
  corpusVersion: string;
  /** Consolidation snapshot date this provision belongs to (NOT NULL in the schema). */
  consolidationDate: string;
  supersedesSectionId?: string | null;
}

export type PromoteResult =
  | { status: 'promoted'; section_id: string }
  | { status: 'rejected_duplicate'; duplicate_of: string }
  | { status: 'version_conflict'; existing_section_id: string };

/** Hex SHA-256, the same digest the Python engine stores in content_hash. */
export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** True when D1 rejected an insert because this provision and version already exists. */
function isProvisionVersionConflict(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /UNIQUE constraint failed: sections\.authority_id/.test(message);
}

/**
 * Duplicate meaning is provision identity, not wording. Identical text is allowed across different
 * provisions, authorities and historical versions. A duplicate is the same provision at the same
 * effective date with the same content hash, which is either a repeated ingestion or a racing promotion.
 * The same provision and effective date with different wording is a version conflict that needs review.
 *
 * Concurrency: the unique index on (authority_id, section_number, effective_date) makes the write atomic.
 * A conflicting insert rolls back the whole batch, then the winner is read to classify the outcome.
 */
export async function promoteVerifiedSection(db: D1Like, input: PromoteInput): Promise<PromoteResult> {
  const reviewer = requireText(input.reviewer, 'reviewer', 200);
  const item = await db
    .prepare('SELECT * FROM learning_queue WHERE queue_id = ?')
    .bind(input.queueId)
    .first<LearningQueueItem>();
  if (!item) throw new Error(`Queue item ${input.queueId} not found.`);
  if (!isAuthoritativeUrl(item.source_url)) throw new Error('Cannot promote item without an authoritative source URL.');

  const contentHash = await sha256Hex(item.proposed_text);
  const lookupVersion = () =>
    db
      .prepare(
        `SELECT section_id, content_hash FROM sections
          WHERE authority_id = ? AND section_number = ? AND effective_date = ? LIMIT 1`,
      )
      .bind(input.authorityId, item.section_number, item.effective_date)
      .first<{ section_id: string; content_hash: string }>();

  const finish = async (status: 'rejected_duplicate' | 'conflict_requires_review', note: string) => {
    await db
      .prepare('UPDATE learning_queue SET status = ?, review_notes = ? WHERE queue_id = ?')
      .bind(status, note, input.queueId)
      .run();
  };

  const existing = await lookupVersion();
  if (existing) {
    if (existing.content_hash === contentHash) {
      await finish('rejected_duplicate', `Duplicate of ${existing.section_id} reviewed by ${reviewer}`);
      return { status: 'rejected_duplicate', duplicate_of: String(existing.section_id) };
    }
    await finish('conflict_requires_review', `Same provision and effective date as ${existing.section_id} with different wording; reviewer ${reviewer}`);
    return { status: 'version_conflict', existing_section_id: String(existing.section_id) };
  }

  const statements: D1PreparedLike[] = [];
  if (input.supersedesSectionId) {
    statements.push(db.prepare('UPDATE sections SET superseded_date = ? WHERE section_id = ?').bind(item.effective_date, input.supersedesSectionId));
  }
  statements.push(
    db
      .prepare(
        `INSERT INTO sections
           (section_id, authority_id, section_number, title, tier, hierarchy_level, effective_date, consolidation_date,
            superseded_date, source_url, text, keywords_json, cross_references_json, content_hash, corpus_version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, '[]', '[]', ?, ?)`,
      )
      .bind(
        input.sectionId,
        input.authorityId,
        item.section_number,
        input.title,
        input.tier,
        input.hierarchyLevel,
        item.effective_date,
        input.consolidationDate,
        item.source_url,
        item.proposed_text,
        contentHash,
        input.corpusVersion,
      ),
  );
  statements.push(
    db
      .prepare("UPDATE learning_queue SET status = 'promoted', review_notes = ? WHERE queue_id = ?")
      .bind(`Verified and promoted by ${reviewer}`, input.queueId),
  );

  try {
    await db.batch(statements);
  } catch (error) {
    if (!isProvisionVersionConflict(error)) throw error;
    // Another promotion took this provision and version between the check and the insert. The batch rolled back.
    const winner = await lookupVersion();
    if (winner && winner.content_hash === contentHash) {
      await finish('rejected_duplicate', `Duplicate of ${winner.section_id} reviewed by ${reviewer}`);
      return { status: 'rejected_duplicate', duplicate_of: String(winner.section_id) };
    }
    const winnerId = winner ? String(winner.section_id) : 'an existing section';
    await finish('conflict_requires_review', `Same provision and effective date as ${winnerId} with different wording; reviewer ${reviewer}`);
    return { status: 'version_conflict', existing_section_id: winnerId };
  }
  return { status: 'promoted', section_id: input.sectionId };
}
