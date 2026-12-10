/**
 * Verified ingestion: a stored section counts as verified only when all of these hold.
 *   1. The snapshot URL is on the official-domain allow-list.
 *   2. If an expected hash is pinned, the snapshot's SHA-256 equals it (the snapshot is the one that was reviewed).
 *   3. The section's source_url equals the snapshot URL.
 *   4. The section's text appears in the snapshot after whitespace and quote normalization.
 * Anything else is unverified, with a reason. Pure: the caller supplies the snapshot text and the hash function.
 * Nothing is fetched here. The snapshot must be captured and reviewed separately.
 */

export interface VerifiableSection {
  section_id: string;
  source_url: string;
  text: string;
}

export interface SnapshotInput {
  url: string;
  text: string;
  expectedSha256?: string;
}

export type VerificationFailure = 'SNAPSHOT_URL_NOT_OFFICIAL' | 'SNAPSHOT_HASH_MISMATCH' | 'SECTION_URL_MISMATCH' | 'TEXT_NOT_IN_SNAPSHOT' | 'TEXT_EMPTY';

export interface SectionVerdict {
  section_id: string;
  verified: boolean;
  reason?: VerificationFailure;
}

/** Collapses whitespace and maps typographic quotes and dashes to ASCII so layout differences do not fail a match. */
export function normalizeForMatch(s: string): string {
  return s
    .replace(/[‘’‚′]/g, "'")
    .replace(/[“”„″]/g, '"')
    .replace(/[‐-―−]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

export async function verifySectionsAgainstSnapshot(input: {
  sections: VerifiableSection[];
  snapshot: SnapshotInput;
  isAllowedUrl: (url: string) => boolean;
  sha256Hex: (text: string) => Promise<string>;
}): Promise<{ verified: number; unverified: number; verdicts: SectionVerdict[] }> {
  const { sections, snapshot, isAllowedUrl, sha256Hex } = input;
  const snapshotLevel = await snapshotFailure(snapshot, isAllowedUrl, sha256Hex);
  const haystack = normalizeForMatch(snapshot.text);
  const verdicts: SectionVerdict[] = sections.map((s) => {
    if (snapshotLevel) return { section_id: s.section_id, verified: false, reason: snapshotLevel };
    if (s.source_url !== snapshot.url) return { section_id: s.section_id, verified: false, reason: 'SECTION_URL_MISMATCH' };
    const needle = normalizeForMatch(s.text);
    if (needle === '') return { section_id: s.section_id, verified: false, reason: 'TEXT_EMPTY' };
    if (!haystack.includes(needle)) return { section_id: s.section_id, verified: false, reason: 'TEXT_NOT_IN_SNAPSHOT' };
    return { section_id: s.section_id, verified: true };
  });
  const verified = verdicts.filter((v) => v.verified).length;
  return { verified, unverified: verdicts.length - verified, verdicts };
}

async function snapshotFailure(snapshot: SnapshotInput, isAllowedUrl: (u: string) => boolean, sha256Hex: (t: string) => Promise<string>): Promise<VerificationFailure | null> {
  if (!isAllowedUrl(snapshot.url)) return 'SNAPSHOT_URL_NOT_OFFICIAL';
  if (snapshot.expectedSha256 !== undefined && (await sha256Hex(snapshot.text)) !== snapshot.expectedSha256) return 'SNAPSHOT_HASH_MISMATCH';
  return null;
}
