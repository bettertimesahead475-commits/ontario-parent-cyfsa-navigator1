import { createHash } from 'node:crypto';

// These are editorial summaries of individually reviewed provisions. The retrieval date is when
// the search snippets informing this file were pulled; it is NOT a legal effective date and must
// never be stored as one. The internal legacy version key is instead keyed to the verified official
// consolidation period each source actually reports, since CYFSA and the Family Law Rules have
// different current consolidation start dates.
const retrievedOn = '2026-12-07';
// Conservative upper bound of the verified e-Laws currency window. Use only when source currency
// actually supports extending "through" to this date; otherwise leave applicableThrough narrower.
const conservativeThrough = '2026-11-18';
const sources = [
  {
    id: 'cyfsa_2017',
    // Original commencement proclamation date. NOT asserted as continuous wording/applicability;
    // only the verified snapshot interval below is relied on for currency of the stored text.
    authorityRegistryDate: '2018-04-30',
    consolidationStart: '2026-07-01',
    consolidationVersion: 'ontario-reviewed-temporal-2026-12-07-v2',
    title: 'Child, Youth and Family Services Act, 2017',
    shortName: 'CYFSA',
    citation: 'S.O. 2017, c. 14, Sched. 1',
    tier: 'provincial_statute',
    hierarchy: 3,
    url: 'https://www.ontario.ca/laws/statute/17c14',
    sections: [
      ['88', 'Time in place of safety limited', 'For children brought to a place of safety under the provisions specified in section 88, the Act requires one of its listed steps as soon as practicable and within five days. The steps include bringing the matter before a court for a child protection hearing under subsection 90(1).', ['five days', 'place of safety', 'first hearing'], ['cyfsa_2017_90_1'], '2018-04-30', 'https://www.ontario.ca/page/schedule-order-council-6142018'],
      ['90(1)', 'Child protection hearing', 'When an application is made under subsection 81(1) or the protection question is brought before the court, the court holds a hearing to determine whether the child needs protection and makes an order under section 101.', ['child protection hearing', 'protection finding'], [], '2018-04-30', 'https://www.ontario.ca/page/schedule-order-council-6142018'],
    ],
  },
  {
    id: 'flr_114_99',
    // This is the existing authority registry value, not verified commencement of either subrule; see
    // per-section verifiedEffectiveDate overrides below (r33(1) first-hearing row only; r33(6) NULL).
    authorityRegistryDate: '1999-09-15',
    consolidationStart: '2026-09-18',
    consolidationVersion: 'ontario-reviewed-temporal-2026-12-07-v2',
    title: 'Family Law Rules',
    shortName: 'Family Law Rules',
    citation: 'O. Reg. 114/99 (under Courts of Justice Act, R.S.O. 1990, c. C.43)',
    tier: 'regulation_and_court_rules',
    hierarchy: 4,
    url: 'https://www.ontario.ca/laws/regulation/990114',
    sections: [
      // Verified only for the first-hearing row of r33(1) (O. Reg. 298/18 ss.17(1), 24(3)); this is
      // explicitly not a claim about the rest of rule 33(1).
      ['33(1)', 'Child protection timetable', 'Rule 33(1) sets a timetable for child protection cases, including status reviews. It lists five days from the start of the case for the first hearing if the child was brought to a place of safety.', ['timetable', 'first hearing', 'five days'], ['cyfsa_2017_88'], '2018-04-30', 'https://www.ontario.ca/laws/regulation/r18298'],
      ['33(6)', 'Temporary care and custody evidence', 'Evidence at a temporary care and custody hearing is given by affidavit unless the court orders otherwise.', ['affidavit', 'temporary care and custody hearing'], [], null, null],
    ],
  },
];

function literal(value) {
  if (value === null) return 'NULL';
  if (typeof value === 'number') return String(value);
  return "'" + value.replaceAll("'", "''") + "'";
}

// An exact replay is a no-op. A collision with different data is an error,
// including an existing version stored under a different section ID.
function insert(table, values) {
  const entries = Object.entries(values);
  return 'INSERT INTO ' + table + ' (' + entries.map(([key]) => key).join(', ') +
    ') SELECT ' + entries.map(([, value]) => literal(value)).join(', ') +
    ' WHERE NOT EXISTS (SELECT 1 FROM ' + table + ' WHERE ' +
    entries.map(([key, value]) => {
      // Staging's earlier authority registry calls the same authoritative e-Laws source 'official'.
      // Match an exact authority except for this known vocabulary alias; do not rewrite legacy rows.
      if (table === 'authorities' && key === 'source_reliability' && value === 'official_government') {
        return "source_reliability IN ('official', 'official_government')";
      }
      return key + ' IS ' + literal(value);
    }).join(' AND ') + ');';
}

// New internal legacy version key per source: official consolidation start, NOT retrieval date and
// NOT original commencement. Row IDs/corpus IDs below are new (suffixed '_v2') so these INSERTs
// cannot collide with or overwrite the earlier '<snapshot>-ontario-1' seed rows; the existing
// authority 'id' values are left exactly as before (byte-identical) so the authorities table only
// no-ops on replay instead of blocking staging reconciliation with a false conflict.
for (const source of sources) {
  console.log(insert('authorities', {
    id: source.id, title: source.title, short_name: source.shortName,
    tier: source.tier, hierarchy_level: source.hierarchy, jurisdiction: 'Ontario',
    citation: source.citation, effective_date: source.authorityRegistryDate, repeal_date: null,
    source_url: source.url, source_reliability: 'official_government', verification_status: 'verified',
  }));
  for (const [number, title, text, keywords, crossReferences, sectionVerifiedDate, sectionVerifiedUrl] of source.sections) {
    const applicableFrom = source.consolidationStart;
    // Through-date is bounded by verified consolidation currency; only reach the conservative
    // retrieval-adjacent ceiling when the source's own currency statement supports it.
    const applicableThrough = conservativeThrough;
    const provenance = {
      schema_version: 1,
      text_kind: 'editorial_summary',
      retrieved_on: retrievedOn,
      applicable_from: applicableFrom,
      applicable_through: applicableThrough,
      consolidation_source_url: source.url,
      verified_effective_date: sectionVerifiedDate,
      verified_effective_date_url: sectionVerifiedUrl,
      effective_date_scope: number === '33(1)' ? 'first_hearing_row_only' : sectionVerifiedDate ? 'original_provision_commencement' : 'unverified',
      notes:
        'Legacy/original-commencement date, if present, is not evidence of unchanged wording or ' +
        'continuous historical applicability; only the applicable_from/applicable_through window ' +
        'above is a verified snapshot interval for this row.',
    };
    console.log(insert('sections', {
      section_id: source.id + '_' + number.replace('(', '_').replace(')', '') + '_v2',
      authority_id: source.id, section_number: number, title,
      tier: source.tier, hierarchy_level: source.hierarchy,
      effective_date: source.consolidationStart, consolidation_date: source.consolidationStart,
      verified_effective_date: sectionVerifiedDate,
      historical_applicability: JSON.stringify(provenance), superseded_date: null, source_url: source.url,
      text, keywords_json: JSON.stringify(keywords),
      cross_references_json: JSON.stringify(crossReferences.map((ref) => ref + '_v2')),
      content_hash: createHash('sha256').update(text).digest('hex'), corpus_version: source.consolidationVersion,
    }));
  }
}
