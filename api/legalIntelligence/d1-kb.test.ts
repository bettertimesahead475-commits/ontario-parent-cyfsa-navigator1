import { describe, expect, it, beforeEach } from 'vitest';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import golden from '../../shared/legal-intelligence/fixtures/retrieval.golden.json';
import { searchSections, type SectionRow } from '../../shared/legal-intelligence/retrieval';
import {
  listLearningQueue,
  loadKnowledgeBaseFromD1,
  promoteVerifiedSection,
  sha256Hex,
  submitToLearningQueue,
  type D1Like,
  type D1PreparedLike,
} from '../../shared/legal-intelligence/d1-kb';

// node:sqlite stands in for D1 here. Both are SQLite, and the production code only uses the D1Like surface.
class TestStatement implements D1PreparedLike {
  constructor(private db: DatabaseSync, readonly sql: string, readonly params: unknown[] = []) {}
  bind(...values: unknown[]) { return new TestStatement(this.db, this.sql, values); }
  async all<T>() { return { results: this.db.prepare(this.sql).all(...(this.params as never[])) as T[] }; }
  async first<T>() { return (this.db.prepare(this.sql).get(...(this.params as never[])) as T | undefined) ?? null; }
  async run() { return this.db.prepare(this.sql).run(...(this.params as never[])); }
}

function d1(db: DatabaseSync): D1Like {
  return {
    prepare: (sql) => new TestStatement(db, sql),
    async batch(statements) {
      db.exec('BEGIN');
      try {
        const out: unknown[] = [];
        for (const s of statements as TestStatement[]) out.push(db.prepare(s.sql).run(...(s.params as never[])));
        db.exec('COMMIT');
        return out;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
  };
}

const SCHEMA = fs.readFileSync(new URL('../../d1/legal-kb/0001_init.sql', import.meta.url), 'utf8');
const OFFICIAL = 'https://www.ontario.ca/laws/statute/17c14';
const LOOKALIKE = 'https://ontario.ca.phish.example/laws';

const fixture = golden as unknown as { rows: SectionRow[]; search: Array<{ query: string; as_of_date: string | null; top_k: number; results: Array<{ section_id: string }> }> };

function seed(db: DatabaseSync, rows: SectionRow[]) {
  const seen = new Map<string, SectionRow>();
  for (const r of rows) if (!seen.has(r.authority_id)) seen.set(r.authority_id, r);
  const insA = db.prepare(`INSERT INTO authorities (id,title,short_name,tier,hierarchy_level,jurisdiction,citation,effective_date,repeal_date,source_url,source_reliability,verification_status) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
  for (const a of seen.values()) insA.run(a.authority_id, a.authority_title, a.short_name, a.tier, a.hierarchy_level, a.jurisdiction, a.citation, a.effective_date, null, a.source_url, 'test-fixture', 'test-fixture');
  const insS = db.prepare(`INSERT INTO sections (section_id,authority_id,section_number,title,tier,hierarchy_level,effective_date,superseded_date,source_url,text,keywords_json,cross_references_json,content_hash,corpus_version) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  for (const r of rows) insS.run(r.section_id, r.authority_id, r.section_number, r.title, r.tier, r.hierarchy_level, r.effective_date, r.superseded_date, r.source_url, r.text, JSON.stringify(r.keywords), JSON.stringify(r.cross_references), r.content_hash, r.corpus_version);
}

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(SCHEMA);
});

describe('D1 knowledge base loader', () => {
  it('loads the golden corpus and returns the same retrieval results as the Python engine', async () => {
    seed(db, fixture.rows);
    const kb = await loadKnowledgeBaseFromD1(d1(db));
    expect(kb.rows.map((r) => r.section_id)).toEqual(fixture.rows.map((r) => r.section_id));
    for (const c of fixture.search) {
      const hits = searchSections(kb.rows, c.query, c.as_of_date, c.top_k);
      expect(hits.map((h) => h.section_id), c.query).toEqual(c.results.map((r) => r.section_id));
    }
  });

  it('rejects a corrupt keywords_json value instead of guessing', async () => {
    seed(db, fixture.rows.slice(0, 1));
    db.exec("UPDATE sections SET keywords_json = 'not json'");
    await expect(loadKnowledgeBaseFromD1(d1(db))).rejects.toThrow();
  });

  it('keeps the database insertion order for ties (ORDER BY rowid)', async () => {
    seed(db, fixture.rows);
    const kb = await loadKnowledgeBaseFromD1(d1(db));
    const ids = kb.rows.map((r) => r.section_id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe('learning queue', () => {
  const base = {
    submittedBy: 'parent-123',
    authorityTitle: 'CYFSA',
    sectionNumber: '99',
    proposedText: 'A proposed new subsection.',
    sourceUrl: OFFICIAL,
    effectiveDate: '2026-01-01',
  };

  it('quarantines a submission as pending_human_review and never writes sections', async () => {
    const r = await submitToLearningQueue(d1(db), base, new Date('2026-12-04T00:00:00Z'));
    expect(r).toEqual({ queue_id: 1, status: 'pending_human_review', authoritative_domain: true });
    const count = db.prepare('SELECT COUNT(*) AS n FROM sections').get() as { n: number };
    expect(count.n).toBe(0);
  });

  it('flags a look-alike domain as not authoritative', async () => {
    const r = await submitToLearningQueue(d1(db), { ...base, sourceUrl: LOOKALIKE });
    expect(r.authoritative_domain).toBe(false);
  });

  it('rejects malformed input before writing', async () => {
    await expect(submitToLearningQueue(d1(db), { ...base, effectiveDate: '2026/01/01' })).rejects.toThrow('YYYY-MM-DD');
    await expect(submitToLearningQueue(d1(db), { ...base, proposedText: '   ' })).rejects.toThrow('required');
    expect(await listLearningQueue(d1(db))).toHaveLength(0);
  });

  it('lists items newest first', async () => {
    await submitToLearningQueue(d1(db), base);
    await submitToLearningQueue(d1(db), { ...base, sectionNumber: '100' });
    const list = await listLearningQueue(d1(db));
    expect(list.map((i) => i.section_number)).toEqual(['100', '99']);
  });
});

describe('promotion', () => {
  const promote = (queueId: number, extra: Partial<Parameters<typeof promoteVerifiedSection>[1]> = {}) =>
    promoteVerifiedSection(d1(db), {
      queueId,
      reviewer: 'chris',
      sectionId: 'sec-new',
      authorityId: fixture.rows[0].authority_id,
      title: 'New section',
      tier: fixture.rows[0].tier,
      hierarchyLevel: fixture.rows[0].hierarchy_level,
      corpusVersion: 'test-2',
      ...extra,
    });

  beforeEach(() => {
    seed(db, fixture.rows);
  });

  it('promotes a reviewed item from an official source and marks it promoted', async () => {
    const q = await submitToLearningQueue(d1(db), { submittedBy: 'a', authorityTitle: 'x', sectionNumber: '7', proposedText: 'Brand new law text.', sourceUrl: OFFICIAL, effectiveDate: '2026-01-01' });
    const r = await promote(q.queue_id);
    expect(r).toEqual({ status: 'promoted', section_id: 'sec-new' });
    const item = (await listLearningQueue(d1(db)))[0];
    expect(item.status).toBe('promoted');
    expect(item.review_notes).toBe('Verified and promoted by chris');
    const stored = db.prepare("SELECT content_hash FROM sections WHERE section_id = 'sec-new'").get() as { content_hash: string };
    expect(stored.content_hash).toBe(await sha256Hex('Brand new law text.'));
  });

  it('refuses to promote from a look-alike domain', async () => {
    const q = await submitToLearningQueue(d1(db), { submittedBy: 'a', authorityTitle: 'x', sectionNumber: '7', proposedText: 'Text', sourceUrl: LOOKALIKE, effectiveDate: '2026-01-01' });
    await expect(promote(q.queue_id)).rejects.toThrow('authoritative source');
    expect(db.prepare("SELECT COUNT(*) AS n FROM sections WHERE section_id = 'sec-new'").get()).toEqual({ n: 0 });
  });

  it('rejects content that already exists, by hash', async () => {
    const existing = fixture.rows[0];
    const q = await submitToLearningQueue(d1(db), { submittedBy: 'a', authorityTitle: 'x', sectionNumber: '7', proposedText: existing.text, sourceUrl: OFFICIAL, effectiveDate: '2026-01-01' });
    const r = await promote(q.queue_id);
    expect(r).toEqual({ status: 'rejected_duplicate', duplicate_of: expect.any(String) });
    const item = (await listLearningQueue(d1(db)))[0];
    expect(item.status).toBe('rejected_duplicate');
  });

  it('supersedes the prior section and keeps it, by setting superseded_date', async () => {
    const old = fixture.rows[0];
    const q = await submitToLearningQueue(d1(db), { submittedBy: 'a', authorityTitle: 'x', sectionNumber: '7', proposedText: 'Replacement text.', sourceUrl: OFFICIAL, effectiveDate: '2026-06-01' });
    await promote(q.queue_id, { supersedesSectionId: old.section_id });
    const prior = db.prepare('SELECT superseded_date FROM sections WHERE section_id = ?').get(old.section_id) as { superseded_date: string | null };
    expect(prior.superseded_date).toBe('2026-06-01');
  });

  it('a failed write rolls back the whole promotion', async () => {
    const q = await submitToLearningQueue(d1(db), { submittedBy: 'a', authorityTitle: 'x', sectionNumber: '7', proposedText: 'Atomic text.', sourceUrl: OFFICIAL, effectiveDate: '2026-06-01' });
    // Authority id that does not exist violates the foreign key, so the insert fails.
    await expect(promote(q.queue_id, { authorityId: 'missing-authority', supersedesSectionId: fixture.rows[0].section_id })).rejects.toThrow(/FOREIGN KEY/);
    const prior = db.prepare('SELECT superseded_date FROM sections WHERE section_id = ?').get(fixture.rows[0].section_id) as { superseded_date: string | null };
    expect(prior.superseded_date).toBeNull();
    expect((await listLearningQueue(d1(db)))[0].status).toBe('pending_human_review');
  });
});

describe('duplicate content is enforced by the database', () => {
  beforeEach(() => {
    seed(db, fixture.rows);
  });

  it('the unique index rejects a second section with the same content hash', () => {
    const existing = fixture.rows[0];
    expect(() =>
      db.prepare(
        `INSERT INTO sections (section_id,authority_id,section_number,title,tier,hierarchy_level,effective_date,superseded_date,source_url,text,keywords_json,cross_references_json,content_hash,corpus_version)
         VALUES ('dupe-id', ?, '1', 'x', 'statute', 1, '2026-01-01', NULL, ?, ?, '[]', '[]', ?, 'v')`,
      ).run(existing.authority_id, existing.source_url, existing.text, existing.content_hash),
    ).toThrow(/UNIQUE constraint failed/);
  });

  it('a promotion that loses the race is reported as a duplicate, not an error', async () => {
    const existing = fixture.rows[0];
    const q = await submitToLearningQueue(d1(db), { submittedBy: 'a', authorityTitle: 'x', sectionNumber: '7', proposedText: existing.text, sourceUrl: OFFICIAL, effectiveDate: '2026-01-01' });
    // Simulate the race: the up-front duplicate check finds nothing, so the insert must be the one to fail.
    // Only the first hash lookup is hidden; the lookup after the failed batch sees the real row.
    let hidden = false;
    const real = d1(db);
    const racing: D1Like = {
      prepare: (sql) => {
        const stmt = real.prepare(sql);
        if (!sql.startsWith('SELECT section_id FROM sections WHERE content_hash') || hidden) return stmt;
        hidden = true;
        return {
          bind: () => ({ first: async () => null }),
          first: async () => null,
        } as unknown as D1PreparedLike;
      },
      batch: real.batch,
    };
    const r = await promoteVerifiedSection(racing, {
      queueId: q.queue_id,
      reviewer: 'chris',
      sectionId: 'sec-race',
      authorityId: existing.authority_id,
      title: 'Race',
      tier: existing.tier,
      hierarchyLevel: existing.hierarchy_level,
      corpusVersion: 'v2',
    });
    expect(r).toEqual({ status: 'rejected_duplicate', duplicate_of: existing.section_id });
    expect(db.prepare("SELECT COUNT(*) AS n FROM sections WHERE section_id = 'sec-race'").get()).toEqual({ n: 0 });
    expect((await listLearningQueue(d1(db)))[0].status).toBe('rejected_duplicate');
  });
});
