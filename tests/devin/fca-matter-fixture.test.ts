import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { locateQuote } from '../../shared/quoteVerification';
import { findContradictionCandidates } from '../../shared/contradictionCandidates';

const dir = 'tests/fixtures/fca-matter/';
const expected = JSON.parse(readFileSync(dir + 'expected.json', 'utf8'));
const doc = (name: string) => readFileSync(dir + name, 'utf8');
const TYPES = ['ESTABLISHED_FACT', 'JUDICIAL_FINDING', 'ALLEGATION', 'DIRECT_OBSERVATION', 'HEARSAY', 'ADMISSION', 'OPINION', 'DISPUTED_STATEMENT', 'AI_INFERENCE'];

describe('synthetic FCA matter fixture', () => {
  for (const f of expected.findings) {
    it(`${f.id}: every supporting and conflicting quote is located word for word on its page`, () => {
      expect(TYPES).toContain(f.type);
      expect(f.supporting.length).toBeGreaterThan(0);
      expect(Array.isArray(f.conflicting)).toBe(true);
      for (const ref of [...f.supporting, ...f.conflicting]) {
        const loc = locateQuote(doc(ref.doc), ref.quote);
        expect(loc.status, `${ref.doc}: ${ref.quote}`).toBe('EXACT');
        expect(loc.page, `${ref.doc}: ${ref.quote}`).toBe(ref.page);
      }
    });
  }

  it('keeps a quote that is not in the record from verifying', () => {
    expect(locateQuote(doc('01-affidavit-worker.txt'), 'The parent was intoxicated.').status).toBe('ABSENT');
  });

  for (const pair of expected.statementPairs) {
    it(`statement pair ${pair.a.id} / ${pair.b.id}: ${pair.expect === 'CANDIDATE' ? 'a review candidate, never a finding' : 'not compared (different days)'}`, () => {
      const out = findContradictionCandidates([pair.a, pair.b]);
      if (pair.expect === 'NONE') return expect(out).toEqual([]);
      expect(out).toHaveLength(1);
      expect(out[0].status).toBe('CANDIDATE_REQUIRES_REVIEW');
      expect(out[0].alternativeExplanations.length).toBeGreaterThan(0);
    });
  }
});
