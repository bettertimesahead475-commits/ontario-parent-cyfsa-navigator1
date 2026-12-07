import { createHash } from 'node:crypto';

// These are editorial summaries of individually reviewed provisions. The snapshot
// date is a retrieval boundary, not a claim about when a provision entered force.
const snapshot = '2026-12-07';
const version = snapshot + '-ontario-1';
const sources = [
  {
    id: 'cyfsa_2017',
    effectiveDate: '2018-04-30',
    title: 'Child, Youth and Family Services Act, 2017',
    shortName: 'CYFSA',
    citation: 'S.O. 2017, c. 14, Sched. 1',
    tier: 'provincial_statute',
    hierarchy: 3,
    url: 'https://www.ontario.ca/laws/statute/17c14',
    sections: [
      ['88', 'Time in place of safety limited', 'For children brought to a place of safety under the provisions specified in section 88, the Act requires one of its listed steps as soon as practicable and within five days. The steps include bringing the matter before a court for a child protection hearing under subsection 90(1).', ['five days', 'place of safety', 'first hearing'], ['cyfsa_2017_90_1']],
      ['90(1)', 'Child protection hearing', 'When an application is made under subsection 81(1) or the protection question is brought before the court, the court holds a hearing to determine whether the child needs protection and makes an order under section 101.', ['child protection hearing', 'protection finding'], []],
    ],
  },
  {
    id: 'flr_114_99',
    effectiveDate: '1999-09-15',
    title: 'Family Law Rules',
    shortName: 'Family Law Rules',
    citation: 'O. Reg. 114/99 (under Courts of Justice Act, R.S.O. 1990, c. C.43)',
    tier: 'regulation_and_court_rules',
    hierarchy: 4,
    url: 'https://www.ontario.ca/laws/regulation/990114',
    sections: [
      ['33(1)', 'Child protection timetable', 'Rule 33(1) sets a timetable for child protection cases, including status reviews. It lists five days from the start of the case for the first hearing if the child was brought to a place of safety.', ['timetable', 'first hearing', 'five days'], ['cyfsa_2017_88']],
      ['33(6)', 'Temporary care and custody evidence', 'Evidence at a temporary care and custody hearing is given by affidavit unless the court orders otherwise.', ['affidavit', 'temporary care and custody hearing'], []],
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
    entries.map(([key, value]) => key + ' IS ' + literal(value)).join(' AND ') + ');';
}

for (const source of sources) {
  console.log(insert('authorities', {
    id: source.id, title: source.title, short_name: source.shortName,
    tier: source.tier, hierarchy_level: source.hierarchy, jurisdiction: 'Ontario',
    citation: source.citation, effective_date: source.effectiveDate, repeal_date: null,
    source_url: source.url, source_reliability: 'official_government', verification_status: 'verified',
  }));
  for (const [number, title, text, keywords, crossReferences] of source.sections) {
    console.log(insert('sections', {
      section_id: source.id + '_' + number.replace('(', '_').replace(')', ''),
      authority_id: source.id, section_number: number, title,
      tier: source.tier, hierarchy_level: source.hierarchy,
      effective_date: snapshot, consolidation_date: snapshot, verified_effective_date: null,
      historical_applicability: null, superseded_date: null, source_url: source.url,
      text, keywords_json: JSON.stringify(keywords), cross_references_json: JSON.stringify(crossReferences),
      content_hash: createHash('sha256').update(text).digest('hex'), corpus_version: version,
    }));
  }
}
