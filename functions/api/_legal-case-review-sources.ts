import ontarioInventory from '../../d1/legal-kb/case-review-source-inventory.json' with { type: 'json' };
import charterInventory from '../../d1/legal-kb/charter-scc-source-inventory.json' with { type: 'json' };
import { loadKnowledgeBaseFromD1, sha256Hex, type D1Like } from '../../shared/legal-intelligence/d1-kb';
import type { SectionRow } from '../../shared/legal-intelligence/retrieval';

export const CASE_SUPPLEMENT_CORPUS = 'on-case-review-supplement-2026-12-07';
export const CHARTER_CASE_CORPUS = 'ca-charter-scc-child-protection-2026-12-07';

/** Production must have the complete reviewed corpus; missing, changed or historic rows fail closed. */
export async function loadCaseReviewSupplement(db: D1Like): Promise<SectionRow[] | null> {
  const kb = await loadKnowledgeBaseFromD1(db);
  const reviewed = new Map(kb.rows.map(r => [r.section_id, r]));
  const manifests = [ontarioInventory, charterInventory];
  if (manifests.length !== 2 || !manifests.some(m => m.corpus_version === CASE_SUPPLEMENT_CORPUS && m.rows.length === 11) || !manifests.some(m => m.corpus_version === CHARTER_CASE_CORPUS && m.rows.length === 5)) return null;
  const all = manifests.flatMap(m => m.rows.map(row => ({ ...row, version: m.corpus_version })));
  const rows = await Promise.all(all.map(async (expected) => {
    const row = reviewed.get(expected.section_id);
    if (row?.corpus_version !== expected.version) return null;
    if (!row || row.authority_id !== expected.authority_id || row.section_number !== expected.section_number ||
      row.source_url !== expected.source_url || row.effective_date !== expected.snapshot_floor ||
      row.superseded_date !== null || row.content_hash !== expected.content_hash ||
      await sha256Hex(row.text) !== expected.content_hash) return null;
    return row;
  }));
  return rows.every((r): r is SectionRow => r !== null) ? rows : null;
}
