import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { validateKbCorpus, planKbIngestion, type KbCorpusInput, type KbAuthorityInput } from '../../shared/legal-intelligence/kb-validation';
import { isAuthoritativeUrl } from '../../shared/legal-intelligence/ingestion';

const seed = JSON.parse(fs.readFileSync(new URL('../../legal-intelligence-engine/data/seed_corpus.json', import.meta.url), 'utf8')) as KbCorpusInput;
const inv = JSON.parse(fs.readFileSync(new URL('../../legal-intelligence-engine/data/legal_authority_inventory.json', import.meta.url), 'utf8')) as { authorities: KbAuthorityInput[] };
const sha = async (t: string) => createHash('sha256').update(t, 'utf8').digest('hex');
const run = (corpus: KbCorpusInput, authorities: KbAuthorityInput[] = inv.authorities) =>
  validateKbCorpus({ corpus, authorities, isAllowedUrl: isAuthoritativeUrl, sha256Hex: sha });

const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v));

describe('legal KB validation and dry-run ingestion (synthetic, offline)', () => {
  it('the repo seed passes structural validation (20 sections, 19 authorities, no issues)', async () => {
    const r = await run(seed);
    expect(r.issues).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.sectionCount).toBe(20);
    expect(r.authorityCount).toBe(19);
  });

  it('flags an unknown authority reference', async () => {
    const c = clone(seed);
    c.sections[0].authority_id = 'missing_authority';
    const r = await run(c);
    expect(r.ok).toBe(false);
    expect(r.issues.map(i => i.code)).toContain('UNKNOWN_AUTHORITY');
  });

  it('flags a duplicate section id', async () => {
    const c = clone(seed);
    c.sections.push({ ...c.sections[0] });
    const r = await run(c);
    expect(r.issues.map(i => i.code)).toContain('DUPLICATE_SECTION');
  });

  it('flags a non-official source URL on a section and on an authority', async () => {
    const c = clone(seed);
    c.sections[0].source_url = 'https://ontario.ca.example.net/x';
    const r = await run(c, inv.authorities.map(a => ({ ...a, source_url: 'https://evil.example.com/x' })));
    const codes = r.issues.map(i => i.code);
    expect(codes).toContain('SECTION_URL_NOT_OFFICIAL');
    expect(codes).toContain('AUTHORITY_URL_NOT_OFFICIAL');
  });

  it('flags impossible dates and a supersession before the effective date', async () => {
    const c = clone(seed);
    c.sections[0].effective_date = '2026-02-30';
    c.sections[1].effective_date = '2020-01-01';
    c.sections[1].superseded_date = '2019-01-01';
    const codes = (await run(c)).issues.map(i => i.code);
    expect(codes).toContain('BAD_DATE');
    expect(codes).toContain('SUPERSEDED_BEFORE_EFFECTIVE');
  });

  it('flags a content hash that does not match the text', async () => {
    const c = clone(seed);
    c.sections[0].content_hash = '0'.repeat(64);
    expect((await run(c)).issues.map(i => i.code)).toContain('HASH_MISMATCH');
  });

  it('accepts a matching content hash', async () => {
    const c = clone(seed);
    c.sections[0].content_hash = await sha(c.sections[0].text);
    expect((await run(c)).issues.map(i => i.code)).not.toContain('HASH_MISMATCH');
  });

  it('flags empty or oversized text and a corpus with no sections', async () => {
    const c = clone(seed);
    c.sections[0].text = '   ';
    c.sections[1].text = 'x'.repeat(50_001);
    const codes = (await run(c)).issues.map(i => i.code);
    expect(codes).toContain('TEXT_EMPTY');
    expect(codes).toContain('TEXT_TOO_LONG');
    expect((await run({ corpus_version: 'v', sections: [] })).issues.map(i => i.code)).toContain('NO_SECTIONS');
  });

  it('dry-run plan writes nothing and reports what a load would do', async () => {
    const r = await run(seed);
    const plan = planKbIngestion(seed, new Set([seed.sections[0].section_id]), r);
    expect(plan.dryRun).toBe(true);
    expect(plan.skipExisting).toBe(1);
    expect(plan.insert).toBe(seed.sections.length - 1);
    expect(plan.wouldWrite).toBe(r.ok);
  });
});
