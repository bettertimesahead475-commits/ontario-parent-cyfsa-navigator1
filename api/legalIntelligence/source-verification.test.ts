import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { verifySectionsAgainstSnapshot, normalizeForMatch, type VerifiableSection } from '../../shared/legal-intelligence/source-verification';
import { isAuthoritativeUrl } from '../../shared/legal-intelligence/ingestion';

const URL_OK = 'https://www.ontario.ca/laws/statute/17c14';
const SNAP = [
  'Part I. Paramount purpose.',
  '1 (1) The paramount purpose of this Act is to promote the best interests, protection and well-being of children.',
  '',
  '74 (2) A child is in need of protection where the child has suffered harm.',
].join('\n');
const sha = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex');
const hash = async (t: string) => sha(t);
const sections = (over: Partial<VerifiableSection>[] = []): VerifiableSection[] => [
  { section_id: 's1', source_url: URL_OK, text: '1 (1) The paramount purpose of this Act is to promote the best interests, protection and well-being of children.' },
  { section_id: 's2', source_url: URL_OK, text: '74 (2) A child is in need of protection where the child has suffered harm.' },
  ...over.map((o, i) => ({ section_id: `x${i}`, source_url: URL_OK, text: '', ...o })),
].slice(0, 2 + over.length);

const verify = (secs: VerifiableSection[], snapshot: { url: string; text: string; expectedSha256?: string }) =>
  verifySectionsAgainstSnapshot({ sections: secs, snapshot, isAllowedUrl: isAuthoritativeUrl, sha256Hex: hash });

describe('verified legal ingestion against a pinned snapshot (synthetic, offline)', () => {
  it('verifies every section whose text is in the pinned, official snapshot', async () => {
    const r = await verify(sections(), { url: URL_OK, text: SNAP, expectedSha256: sha(SNAP) });
    expect(r.verified).toBe(2);
    expect(r.unverified).toBe(0);
  });

  it('is unverified when the snapshot hash does not match the pinned hash', async () => {
    const r = await verify(sections(), { url: URL_OK, text: SNAP, expectedSha256: '0'.repeat(64) });
    expect(r.verdicts.every(v => v.reason === 'SNAPSHOT_HASH_MISMATCH')).toBe(true);
    expect(r.verified).toBe(0);
  });

  it('is unverified when the snapshot URL is not an official domain', async () => {
    const r = await verify(sections(), { url: 'https://ontario.ca.example.net/x', text: SNAP });
    expect(r.verdicts.every(v => v.reason === 'SNAPSHOT_URL_NOT_OFFICIAL')).toBe(true);
  });

  it('is unverified when a section text was changed, even slightly', async () => {
    const secs = sections();
    secs[0].text = secs[0].text.replace('best interests', 'best interest');
    const r = await verify(secs, { url: URL_OK, text: SNAP });
    expect(r.verdicts.find(v => v.section_id === 's1')).toEqual({ section_id: 's1', verified: false, reason: 'TEXT_NOT_IN_SNAPSHOT' });
    expect(r.verdicts.find(v => v.section_id === 's2')?.verified).toBe(true);
  });

  it('is unverified when a section points at a different URL than the snapshot', async () => {
    const secs = sections();
    secs[1].source_url = 'https://www.ontario.ca/other';
    const r = await verify(secs, { url: URL_OK, text: SNAP });
    expect(r.verdicts.find(v => v.section_id === 's2')?.reason).toBe('SECTION_URL_MISMATCH');
  });

  it('treats an empty section text as unverified', async () => {
    const secs = [...sections(), { section_id: 'e', source_url: URL_OK, text: '   ' }];
    const r = await verify(secs, { url: URL_OK, text: SNAP });
    expect(r.verdicts.find(v => v.section_id === 'e')?.reason).toBe('TEXT_EMPTY');
  });

  it('matches across whitespace and typographic quote differences only', async () => {
    const curly = 'The “purpose”  of  this\nAct';
    expect(normalizeForMatch(curly)).toBe('The "purpose" of this Act');
    expect(normalizeForMatch('well–being')).toBe('well-being');
    const secs = [{ section_id: 'q', source_url: URL_OK, text: 'The “paramount” purpose' }];
    const r = await verify(secs, { url: URL_OK, text: 'The "paramount"   purpose of this Act.' });
    expect(r.verified).toBe(1);
  });
});
