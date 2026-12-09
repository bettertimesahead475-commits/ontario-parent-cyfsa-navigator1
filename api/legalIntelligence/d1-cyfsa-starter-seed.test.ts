import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
  loadKnowledgeBaseFromD1,
  type D1Like,
  type D1PreparedLike,
} from '../../shared/legal-intelligence/d1-kb';
import { searchSections, verifySections } from '../../shared/legal-intelligence/retrieval';

const schema = fs.readFileSync(new URL('../../d1/legal-kb/0001_init.sql', import.meta.url), 'utf8');
const seed = fs.readFileSync(
  new URL('../../d1/legal-kb/seed-on-cyfsa-part-v-starter-2026-12-06.sql', import.meta.url), 'utf8',
);
const source = 'https://www.ontario.ca/laws/statute/17c14';
const version = 'on-cyfsa-part-v-starter-2026-12-06';

function readOnlyD1(db: DatabaseSync): D1Like {
  return {
    prepare: (sql: string): D1PreparedLike => ({
      async all<T>() { return { results: db.prepare(sql).all() as T[] }; },
      async first<T>() { return (db.prepare(sql).get() ?? null) as T | null; },
      async run() { throw new Error('unexpected write from loader'); },
      bind() { throw new Error('unexpected bind from loader'); },
    }),
    async batch() { throw new Error('unexpected batch from loader'); },
  };
}

describe('source-verified Ontario CYFSA starter corpus', () => {
  it('loads twice with unchanged rows and produces official citations in the existing D1 retrieval path', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec('PRAGMA foreign_keys = ON');
      db.exec(schema);
      // Cloudflare D1 wraps the batch. Local SQLite needs an explicit transaction.
      const apply = () => { db.exec('BEGIN'); db.exec(seed); db.exec('COMMIT'); };
      apply();
      const once = await loadKnowledgeBaseFromD1(readOnlyD1(db));
      apply();
      const twice = await loadKnowledgeBaseFromD1(readOnlyD1(db));
      expect(twice).toEqual(once);
      expect(twice.authorityCitations).toEqual(['S.O. 2017, c. 14, Sched. 1']);
      expect(twice.rows.map((row) => row.section_number)).toEqual(['79', '88', '89', '90', '94', '101', '102']);

      for (const row of twice.rows) {
        expect(row.authority_id).toBe('cyfsa_2017_part_v_starter');
        expect(row.source_url).toBe(source);
        expect(row.corpus_version).toBe(version);
        expect(row.text.length).toBeLessThanOrEqual(700);
        expect(row.content_hash).toEqual(createHash('sha256').update(row.text).digest('hex'));
      }

      const queries = [
        ['Who are the parties to a protection case?', '79'],
        ['What is the five-day rule after a child is removed?', '88'],
        ['What is the limit for a 16 or 17 with consent placement?', '89'],
        ['What is the child protection hearing for?', '90'],
        ['Can a hearing be adjourned more than 30 days?', '94'],
        ['What types of orders can the court make?', '101'],
        ['What is the custody order alternative under section 102?', '102'],
      ];
      for (const [question, section] of queries) {
        const hits = searchSections(twice.rows, question, '2026-12-06', 1);
        expect(hits.map((hit) => hit.section_number), question).toEqual([section]);
        expect(verifySections(twice.rows, hits)[0]).toMatchObject({ verified: true, source_url: source });
      }
      expect(searchSections(twice.rows, 'five-day rule', '2026-06-30')).toEqual([]);
    } finally {
      db.close();
    }
  });
});
