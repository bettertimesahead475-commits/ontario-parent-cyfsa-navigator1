import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { loadKnowledgeBaseFromD1, type D1Like, type D1PreparedLike } from '../../shared/legal-intelligence/d1-kb';
import { isAuthoritativeUrl } from '../../shared/legal-intelligence/ingestion';
import { buildSeedSql, SEED_OUT } from '../../scripts/legal-kb/build-d1-seed.mjs';

const seed = JSON.parse(fs.readFileSync(new URL('../../legal-intelligence-engine/data/seed_corpus.json', import.meta.url), 'utf8'));
const inventory = JSON.parse(fs.readFileSync(new URL('../../legal-intelligence-engine/data/legal_authority_inventory.json', import.meta.url), 'utf8'));
const schema = fs.readFileSync(new URL('../../d1/legal-kb/0001_init.sql', import.meta.url), 'utf8');

class St implements D1PreparedLike {
  constructor(private db: DatabaseSync, private sql: string, private params: unknown[] = []) {}
  bind(...values: unknown[]) { return new St(this.db, this.sql, values); }
  async all<T>() { return { results: this.db.prepare(this.sql).all(...(this.params as never[])) as T[] }; }
  async first<T>() { return (this.db.prepare(this.sql).get(...(this.params as never[])) as T | undefined) ?? null; }
  async run() { return this.db.prepare(this.sql).run(...(this.params as never[])); }
}
const adapter = (db: DatabaseSync): D1Like => ({
  prepare: (sql) => new St(db, sql),
  async batch(stmts) { return stmts.map((s) => (s as St).run()); },
});

describe('legal KB D1 seed (synthetic, offline)', () => {
  it('builds the same SQL that is committed, so the seed file cannot drift from its inputs', () => {
    const rebuilt = buildSeedSql(seed, inventory, isAuthoritativeUrl);
    expect(fs.readFileSync(SEED_OUT, 'utf8')).toBe(rebuilt);
  });

  it('loads through the production loader, with a hash of every text and only official URLs', async () => {
    const db = new DatabaseSync(':memory:');
    db.exec(schema);
    db.exec(fs.readFileSync(SEED_OUT, 'utf8'));
    const kb = await loadKnowledgeBaseFromD1(adapter(db));
    expect(kb.rows).toHaveLength(seed.sections.length);
    for (const row of kb.rows) {
      expect(isAuthoritativeUrl(row.source_url), row.section_id).toBe(true);
      expect(row.content_hash).toBe(createHash('sha256').update(row.text, 'utf8').digest('hex'));
    }
    expect(kb.authorityCitations.length).toBeGreaterThan(0);
  });

  it('is idempotent: applying the seed twice leaves the same rows', async () => {
    const db = new DatabaseSync(':memory:');
    db.exec(schema);
    const sql = fs.readFileSync(SEED_OUT, 'utf8');
    db.exec(sql);
    db.exec(sql);
    const count = db.prepare('SELECT COUNT(*) AS c FROM sections').get() as { c: number };
    expect(count.c).toBe(seed.sections.length);
  });

  it('fails closed when a section cites an authority missing from the inventory', () => {
    const bad = { ...seed, sections: [...seed.sections, { ...seed.sections[0], section_id: 'x', section_number: '999', authority_id: 'not_in_inventory' }] };
    expect(() => buildSeedSql(bad, inventory, isAuthoritativeUrl)).toThrow(/missing from the inventory/);
  });

  it('fails closed when a source URL is not an official domain', () => {
    const bad = { ...seed, sections: seed.sections.map((s: { source_url: string }, i: number) => (i === 0 ? { ...s, source_url: 'https://ontario.ca.example.net/x' } : s)) };
    expect(() => buildSeedSql(bad, inventory, isAuthoritativeUrl)).toThrow(/not an allowed official domain/);
  });
});
