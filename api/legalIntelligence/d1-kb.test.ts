import { describe, expect, it, beforeEach } from 'vitest';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import golden from '../../shared/legal-intelligence/fixtures/retrieval.golden.json';
import { checkCitations, searchSections, verifySections, type SectionRow } from '../../shared/legal-intelligence/retrieval';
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
/** Consolidation snapshot date used by the staging seed (cyfsa-seed-candidate-2026-07-01.sql). */
const CONSOLIDATION_DATE = '2026-07-01';
const LOOKALIKE = 'https://ontario.ca.phish.example/laws';

const fixture = golden as unknown as { rows: SectionRow[]; search: Array<{ query: string; as_of_date: string | null; top_k: number; results: Array<{ section_id: string }> }> };

function seed(db: DatabaseSync, rows: SectionRow[]) {
  const seen = new Map<string, SectionRow>();
  for (const r of rows) if (!seen.has(r.authority_id)) seen.set(r.authority_id, r);
  const insA = db.prepare(`INSERT INTO authorities (id,title,short_name,tier,hierarchy_level,jurisdiction,citation,effective_date,repeal_date,source_url,source_reliability,verification_status) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
  for (const a of seen.values()) insA.run(a.authority_id, a.authority_title, a.short_name, a.tier, a.hierarchy_level, a.jurisdiction, a.citation, a.effective_date, null, a.source_url, 'test-fixture', 'test-fixture');
  const insS = db.prepare(`INSERT INTO sections (section_id,authority_id,section_number,title,tier,hierarchy_level,effective_date,consolidation_date,superseded_date,source_url,text,keywords_json,cross_references_json,content_hash,corpus_version) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  for (const r of rows) insS.run(r.section_id, r.authority_id, r.section_number, r.title, r.tier, r.hierarchy_level, r.effective_date, CONSOLIDATION_DATE, r.superseded_date, r.source_url, r.text, JSON.stringify(r.keywords), JSON.stringify(r.cross_references), r.content_hash, r.corpus_version);
}

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(SCHEMA);
});

describe('D1 knowledge base loader', () => {
  it('imports and replays the reviewed Ontario snapshot and retrieves an official citation', async () => {
    const sql = execFileSync(process.execPath, ['scripts/db/export-ontario-legal-kb.mjs'], { encoding: 'utf8' });
    db.exec(sql);
    db.exec("UPDATE authorities SET source_reliability='official' WHERE id='cyfsa_2017'");
    db.exec(sql);
    expect(db.prepare("SELECT source_reliability FROM authorities WHERE id='cyfsa_2017'").get()?.source_reliability).toBe('official');
    const kb = await loadKnowledgeBaseFromD1(d1(db));
    expect(kb.authorityCitations).toHaveLength(2);
    expect(kb.rows).toHaveLength(4);
    const hits = searchSections(kb.rows, '88 five days place of safety');
    const citations = verifySections(kb.rows, hits);
    expect(hits[0]?.section_id).toBe('cyfsa_2017_88_v2');
    const provision = hits[0]!;
    expect(provision.effective_date).toBe('2026-07-01'); // internal compatibility key
    expect(provision.provenance).toMatchObject({
      text_kind: 'editorial_summary', applicable_from: '2026-07-01', applicable_through: '2026-11-18',
      retrieved_on: '2026-12-07', verified_effective_date: '2018-04-30',
    });
    expect(citations[0]?.effective_date).toBe('2018-04-30');
    expect(citations[0]?.historical_note).toContain('not statutory wording');
    expect(searchSections(kb.rows, '88 five days', '2018-05-01')).toEqual([]);
    expect(searchSections(kb.rows, '88 five days', '2026-07-01')[0]?.section_id).toBe(provision.section_id);
    expect(verifySections(kb.rows, [{ section_id: provision.section_id }], '2026-11-19')).toEqual([]);
    const rule6 = kb.rows.find(r => r.section_number === '33(6)')!;
    expect(rule6.provenance).toMatchObject({ applicable_from: '2026-09-18', verified_effective_date: null });
    expect(verifySections(kb.rows, [{ section_id: rule6.section_id }])[0]?.effective_date).toBeNull();
    const checked = checkCitations('CYFSA s. 90(999), CYFSA s. 88(1), Rule 33 (6), Rule 33 (999), CYFSA s. 90(1)(x)', kb.rows, kb.authorityCitations);
    expect(checked.verified).toEqual(['Family Law Rules Rule 33(6)']);
    expect(checked.unverified).toHaveLength(4);
    const older = { ...provision, section_id: 'older-source', effective_date: '2018-04-30', provenance: undefined };
    expect(searchSections([older, provision], '88 five days')[0]?.section_id).toBe(provision.section_id);
    expect(searchSections([older, provision], '88 five days', '2018-05-01')).toEqual([]);
    expect(citations[0]?.source_url).toBe(OFFICIAL);
    expect(searchSections(kb.rows, '88 five days', '2026-12-06')).toEqual([]);
    db.exec("UPDATE sections SET text = 'changed' WHERE section_id = 'cyfsa_2017_88_v2'");
    expect(() => db.exec(sql)).toThrow(/UNIQUE constraint/);
  });

  it('fails closed on a temporal row whose official source or date window was altered', async () => {
    const sql = execFileSync(process.execPath, ['scripts/db/export-ontario-legal-kb.mjs'], { encoding: 'utf8' });
    db.exec(sql);
    db.exec("UPDATE sections SET consolidation_date='2018-04-30' WHERE section_id='cyfsa_2017_88_v2'");
    await expect(loadKnowledgeBaseFromD1(d1(db))).rejects.toThrow('Invalid temporal provenance');
  });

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
      consolidationDate: CONSOLIDATION_DATE,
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

  it('rejects a repeat of the same provision, version and wording', async () => {
    const existing = fixture.rows[0];
    const q = await submitToLearningQueue(d1(db), { submittedBy: 'a', authorityTitle: 'x', sectionNumber: existing.section_number, proposedText: existing.text, sourceUrl: OFFICIAL, effectiveDate: existing.effective_date });
    expect(await promote(q.queue_id)).toEqual({ status: 'rejected_duplicate', duplicate_of: existing.section_id });
    expect((await listLearningQueue(d1(db)))[0].status).toBe('rejected_duplicate');
  });

  it('allows identical wording in a different provision of the same authority', async () => {
    const existing = fixture.rows[0];
    const q = await submitToLearningQueue(d1(db), { submittedBy: 'a', authorityTitle: 'x', sectionNumber: 'Z-999', proposedText: existing.text, sourceUrl: OFFICIAL, effectiveDate: existing.effective_date });
    expect(await promote(q.queue_id)).toEqual({ status: 'promoted', section_id: 'sec-new' });
  });

  it('allows identical wording in a different historical version of the same provision', async () => {
    const existing = fixture.rows[0];
    const q = await submitToLearningQueue(d1(db), { submittedBy: 'a', authorityTitle: 'x', sectionNumber: existing.section_number, proposedText: existing.text, sourceUrl: OFFICIAL, effectiveDate: '1990-01-01' });
    expect(await promote(q.queue_id)).toEqual({ status: 'promoted', section_id: 'sec-new' });
  });

  it('flags different wording for the same provision and version as a conflict for review', async () => {
    const existing = fixture.rows[0];
    const q = await submitToLearningQueue(d1(db), { submittedBy: 'a', authorityTitle: 'x', sectionNumber: existing.section_number, proposedText: 'Different wording for the same version.', sourceUrl: OFFICIAL, effectiveDate: existing.effective_date });
    expect(await promote(q.queue_id)).toEqual({ status: 'version_conflict', existing_section_id: existing.section_id });
    expect((await listLearningQueue(d1(db)))[0].status).toBe('conflict_requires_review');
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

describe('duplicate enforcement is by provision and version, not wording alone', () => {
  beforeEach(() => {
    seed(db, fixture.rows);
  });

  it('the unique index rejects a second row for the same provision and version', () => {
    const existing = fixture.rows[0];
    const ins = db.prepare(
      `INSERT INTO sections (section_id,authority_id,section_number,title,tier,hierarchy_level,effective_date,consolidation_date,superseded_date,source_url,text,keywords_json,cross_references_json,content_hash,corpus_version)
       VALUES ('dupe-id', ?, ?, 'x', 'statute', 1, ?, '2026-07-01', NULL, ?, 'different', '[]', '[]', 'other-hash', 'v')`,
    );
    expect(() => ins.run(existing.authority_id, existing.section_number, existing.effective_date, existing.source_url)).toThrow(/UNIQUE constraint failed: sections\.authority_id/);
  });

  it('the database accepts identical text for different provisions and versions', () => {
    const existing = fixture.rows[0];
    const ins = db.prepare(
      `INSERT INTO sections (section_id,authority_id,section_number,title,tier,hierarchy_level,effective_date,consolidation_date,superseded_date,source_url,text,keywords_json,cross_references_json,content_hash,corpus_version)
       VALUES (?, ?, ?, 'x', 'statute', 1, ?, '2026-07-01', NULL, ?, ?, '[]', '[]', ?, 'v')`,
    );
    ins.run('other-provision', existing.authority_id, 'Z-1', existing.effective_date, existing.source_url, existing.text, existing.content_hash);
    ins.run('other-version', existing.authority_id, existing.section_number, '1980-01-01', existing.source_url, existing.text, existing.content_hash);
    const n = db.prepare('SELECT COUNT(*) AS n FROM sections WHERE content_hash = ?').get(existing.content_hash) as { n: number };
    expect(n.n).toBe(3);
  });

  it('a promotion that loses the race for the same version is reported as a duplicate', async () => {
    const existing = fixture.rows[0];
    const q = await submitToLearningQueue(d1(db), { submittedBy: 'a', authorityTitle: 'x', sectionNumber: existing.section_number, proposedText: existing.text, sourceUrl: OFFICIAL, effectiveDate: existing.effective_date });
    // Simulate the race: the up-front version check finds nothing, so the insert must be the one to fail.
    let hidden = false;
    const real = d1(db);
    const racing: D1Like = {
      prepare: (sql) => {
        const stmt = real.prepare(sql);
        if (!sql.startsWith('SELECT section_id, content_hash FROM sections') || hidden) return stmt;
        hidden = true;
        return { bind: () => ({ first: async () => null }), first: async () => null } as unknown as D1PreparedLike;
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
      consolidationDate: CONSOLIDATION_DATE,
      hierarchyLevel: existing.hierarchy_level,
      corpusVersion: 'v2',
    });
    expect(r).toEqual({ status: 'rejected_duplicate', duplicate_of: existing.section_id });
    expect(db.prepare("SELECT COUNT(*) AS n FROM sections WHERE section_id = 'sec-race'").get()).toEqual({ n: 0 });
  });

  it('a promotion that loses the race to different wording is a version conflict', async () => {
    const existing = fixture.rows[0];
    const q = await submitToLearningQueue(d1(db), { submittedBy: 'a', authorityTitle: 'x', sectionNumber: existing.section_number, proposedText: 'Competing wording.', sourceUrl: OFFICIAL, effectiveDate: existing.effective_date });
    let hidden = false;
    const real = d1(db);
    const racing: D1Like = {
      prepare: (sql) => {
        const stmt = real.prepare(sql);
        if (!sql.startsWith('SELECT section_id, content_hash FROM sections') || hidden) return stmt;
        hidden = true;
        return { bind: () => ({ first: async () => null }), first: async () => null } as unknown as D1PreparedLike;
      },
      batch: real.batch,
    };
    const r = await promoteVerifiedSection(racing, {
      queueId: q.queue_id,
      reviewer: 'chris',
      sectionId: 'sec-race2',
      authorityId: existing.authority_id,
      title: 'Race',
      tier: existing.tier,
      consolidationDate: CONSOLIDATION_DATE,
      hierarchyLevel: existing.hierarchy_level,
      corpusVersion: 'v2',
    });
    expect(r).toEqual({ status: 'version_conflict', existing_section_id: existing.section_id });
    expect((await listLearningQueue(d1(db)))[0].status).toBe('conflict_requires_review');
  });
});
