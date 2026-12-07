import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import golden from '../../shared/legal-intelligence/fixtures/retrieval.golden.json';
import type { SectionRow } from '../../shared/legal-intelligence/retrieval';
import type { D1PreparedLike, D1Like } from '../../shared/legal-intelligence/d1-kb';
import { legalModelForAnalyzer, loadLegalKnowledgeBase, onRequest, onRequestPost, REVIEWED_CORPUS_VERSION } from '../../functions/api/v2/legal-chat';
import { ANALYZER_MODELS } from '../../api/services/analyzerModels';

const post = (env: Record<string, string | undefined>, headers: Record<string, string> = {}) =>
  onRequestPost({
    request: new Request('https://example.test/api/v2/legal-chat', { method: 'POST', headers, body: '{"query":"q"}' }),
    env: env as never,
  });

describe('POST /api/v2/legal-chat', () => {
  it('is hidden (404) when LEGAL_CHAT_ENABLED is unset', async () => {
    const r = await post({ FIREBASE_PROJECT_ID: 'p' });
    expect(r.status).toBe(404);
  });

  it('is hidden (404) for any flag value other than "true"', async () => {
    expect((await post({ LEGAL_CHAT_ENABLED: '1', FIREBASE_PROJECT_ID: 'p' })).status).toBe(404);
  });

  it('is hidden (404) for other methods while the flag is off', async () => {
    const r = await onRequest({
      request: new Request('https://example.test/api/v2/legal-chat', { method: 'GET' }),
      env: {} as never,
    });
    expect(r.status).toBe(404);
  });

  it('requires a verified Firebase token when enabled', async () => {
    const r = await post({ LEGAL_CHAT_ENABLED: 'true', FIREBASE_PROJECT_ID: 'p' });
    expect(r.status).toBe(401);
  });

  it('answers 503 rather than writing anything when the store is not configured', async () => {
    const r = await post({ LEGAL_CHAT_ENABLED: 'true' });
    expect(r.status).toBe(503);
  });
});

// node:sqlite stands in for the D1 binding. The production code only uses the D1Like surface.
class TestStatement implements D1PreparedLike {
  constructor(private db: DatabaseSync, readonly sql: string, readonly params: unknown[] = []) {}
  bind(...values: unknown[]) { return new TestStatement(this.db, this.sql, values); }
  async all<T>() { return { results: this.db.prepare(this.sql).all(...(this.params as never[])) as T[] }; }
  async first<T>() { return (this.db.prepare(this.sql).get(...(this.params as never[])) as T | undefined) ?? null; }
  async run() { return this.db.prepare(this.sql).run(...(this.params as never[])); }
}
const asD1 = (db: DatabaseSync): D1Like => ({
  prepare: (sql) => new TestStatement(db, sql),
  async batch() { throw new Error('not used'); },
});

describe('loadLegalKnowledgeBase (LEGAL_KB_DB)', () => {
  const schema = fs.readFileSync(new URL('../../d1/legal-kb/0001_init.sql', import.meta.url), 'utf8');
  const fixture = golden as unknown as { rows: SectionRow[]; authority_citations: string[] };
  let db: DatabaseSync;
  beforeEach(() => {
    db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec(schema);
  });

  it('returns null when the binding is not present, so the route stays 503', async () => {
    expect(await loadLegalKnowledgeBase({})).toBeNull();
  });

  it('returns null for a database with the schema but no sections', async () => {
    expect(await loadLegalKnowledgeBase({ LEGAL_KB_DB: asD1(db) })).toBeNull();
  });

  it('returns null, not a throw, when the database cannot be read', async () => {
    const broken = { prepare: () => { throw new Error('no such table: sections'); }, batch: async () => [] } as D1Like;
    expect(await loadLegalKnowledgeBase({ LEGAL_KB_DB: broken })).toBeNull();
  });

  it('loads only the complete reviewed public corpus and fails closed on modified text', async () => {
    const seed = fs.readFileSync(new URL('../../d1/legal-kb/seed-on-cyfsa-part-v-starter-2026-12-06.sql', import.meta.url), 'utf8');
    const env = { LEGAL_KB_DB: asD1(db), LEGAL_CHAT_VERIFIED_CORPUS_VERSION: REVIEWED_CORPUS_VERSION };
    db.exec(seed);
    expect((await loadLegalKnowledgeBase(env))?.rows.map((row) => row.section_number)).toEqual(['79', '88', '89', '90', '94', '101', '102']);
    expect(await loadLegalKnowledgeBase({ ...env, LEGAL_CHAT_VERIFIED_CORPUS_VERSION: 'unreviewed' })).toBeNull();
    db.exec("UPDATE sections SET text = 'changed' WHERE section_number = '88'");
    expect(await loadLegalKnowledgeBase(env)).toBeNull();
  });

  it('loads every section and authority citation from a seeded database', async () => {
    const seen = new Map<string, SectionRow>();
    for (const r of fixture.rows) if (!seen.has(r.authority_id)) seen.set(r.authority_id, r);
    const insA = db.prepare('INSERT INTO authorities (id,title,short_name,tier,hierarchy_level,jurisdiction,citation,effective_date,repeal_date,source_url,source_reliability,verification_status) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
    for (const a of seen.values()) insA.run(a.authority_id, a.authority_title, a.short_name, a.tier, a.hierarchy_level, a.jurisdiction, a.citation, a.effective_date, null, a.source_url, 'test-fixture', 'test-fixture');
    const insS = db.prepare('INSERT INTO sections (section_id,authority_id,section_number,title,tier,hierarchy_level,effective_date,consolidation_date,superseded_date,source_url,text,keywords_json,cross_references_json,content_hash,corpus_version) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
    for (const r of fixture.rows) insS.run(r.section_id, r.authority_id, r.section_number, r.title, r.tier, r.hierarchy_level, r.effective_date, '2026-07-01', r.superseded_date, r.source_url, r.text, JSON.stringify(r.keywords), JSON.stringify(r.cross_references), r.content_hash, r.corpus_version);

    const kb = await loadLegalKnowledgeBase({ LEGAL_KB_DB: asD1(db) });
    expect(kb?.rows.map((r) => r.section_id)).toEqual(fixture.rows.map((r) => r.section_id));
    expect(kb?.authorityCitations.length).toBeGreaterThan(0);
  });
});

describe('legal assistant model is pinned to the approved analyzer model', () => {
  it('passes the analyzer quick model on every call, so the call is never unpinned', async () => {
    const seen: unknown[] = [];
    const generate = async (_params: unknown, model?: string) => {
      seen.push(model);
      return { text: 'ok', model: 'pinned', usage: null };
    };
    const model = legalModelForAnalyzer(generate as never);
    await model({ system: 's', user: 'u', maxTokens: 100, timeoutMs: 1000 });
    expect(seen).toEqual([ANALYZER_MODELS.QUICK]);
  });
});
