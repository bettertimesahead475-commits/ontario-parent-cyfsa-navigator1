import manifest from '../../d1/legal-kb/parent-launch-reviewed-manifest.json' with { type: 'json' };
import { sha256Hex, type KnowledgeBase } from './d1-kb';

export const REVIEWED_CORPUS_VERSION = 'on-cyfsa-part-v-starter-2026-12-06';
export const EXPANDED_REVIEWED_CORPUS_VERSION = 'on-parent-launch-support-2026-12-08';

/** The expanded public corpus is the union of exactly two reviewed packages. It never loads workspace-review sources. */
function expectedGeneralRows(version: string) {
  if (version !== REVIEWED_CORPUS_VERSION && version !== EXPANDED_REVIEWED_CORPUS_VERSION) return null;
  return manifest.filter((item) => item.corpus_version === REVIEWED_CORPUS_VERSION ||
    (version === EXPANDED_REVIEWED_CORPUS_VERSION && item.corpus_version === version));
}

export function generalReviewedSectionIds(version: string): string[] | null {
  return expectedGeneralRows(version)?.map(({ section_id }) => section_id) ?? null;
}

export async function verifyGeneralReviewedCorpus(kb: KnowledgeBase, version: string): Promise<KnowledgeBase | null> {
  const expected = expectedGeneralRows(version);
  if (!expected) return null;
  const byId = new Map(kb.rows.map((row) => [row.section_id, row]));
  const results = await Promise.all(expected.map(async (item) => {
    const row = byId.get(item.section_id);
    if (!row || row.authority_id !== item.authority_id || row.section_number !== item.section_number ||
      row.corpus_version !== item.corpus_version || row.source_url !== item.source_url ||
      row.effective_date !== item.effective_date || row.superseded_date !== null || row.provenance ||
      row.content_hash !== item.content_hash || !row.text.trim() || row.text.length > 700) return null;
    const metadata = JSON.stringify([
      row.title, row.tier, row.hierarchy_level, row.jurisdiction, row.authority_title, row.short_name,
      row.citation, row.keywords, row.cross_references,
    ]);
    const [textHash, metadataHash] = await Promise.all([sha256Hex(row.text), sha256Hex(metadata)]);
    return textHash === item.content_hash && metadataHash === item.metadata_hash ? row : null;
  }));
  const rows = results.filter((row): row is NonNullable<typeof row> => row !== null);
  const requiredCount = version === REVIEWED_CORPUS_VERSION ? 7 : 16;
  if (rows.length !== requiredCount || new Set(rows.map((row) => row.section_id)).size !== requiredCount) return null;
  return { rows, authorityCitations: [...new Set(rows.map((row) => row.citation))] };
}
