/**
 * The deterministic checks ported from FairFile casecore (fairfile-ca c0aef9c, tests/test_casecore.py), plus the three
 * fictional Ontario files used for the Navigator preview walkthrough. All text here is synthetic.
 */
import { describe, expect, it } from 'vitest';
import { attachments, contradiction as CT, dates, questions as Q, quotes, text } from '../../../shared/casecore';

const paras = (...t: string[]) => t.map(x => ({ text: x }));

describe('text.clean', () => {
  it('undoes ligatures, soft hyphens, line-break hyphens and typographic quotes', () => {
    expect(text.clean('identi\ufb01ed appre\u00adhension')).toBe('identified apprehension');
    expect(text.clean('par-\nental')).toBe('parental');
    expect(text.clean('\u201cno\u00a0concerns\u201d')).toBe('"no concerns"');
  });
});

describe('quotes.foundIn', () => {
  const T = 'I attended the home at 9:00 a.m. The apartment was cluttered and there was no food in the refrigerator.';
  it('accepts the document\'s own words, a lower-cased first letter, ellipses and bracketed insertions', () => {
    expect(quotes.foundIn('The apartment was cluttered', T)).toBe(true);
    expect(quotes.foundIn('the apartment was cluttered', T)).toBe(true);
    expect(quotes.foundIn('apartment was cluttered ... no food in the refrigerator', T)).toBe(true);
    expect(quotes.foundIn('[the worker] attended the home', T)).toBe(true);
  });
  it('rejects changed capitals, added punctuation and words that are not there', () => {
    expect(quotes.foundIn('The Apartment was cluttered', T)).toBe(false);
    expect(quotes.foundIn('was cluttered, and there was no food', T)).toBe(false);
    expect(quotes.foundIn('spotless', T)).toBe(false);
  });
});

describe('quotes.locate', () => {
  const P = paras('Heading line.', 'The worker noted there were no', 'concerns regarding the adequacy of parental care.', 'Other text.');
  it('verifies a quotation split across two paragraphs', () => {
    expect(quotes.locate('noted there were no concerns regarding the adequacy', P, 1)).toMatchObject({ status: 'verified_span', idx: [1, 2] });
  });
  it('moves a quotation cited to the wrong paragraph', () => {
    expect(quotes.locate('concerns regarding the adequacy of parental care', P, 0)).toMatchObject({ status: 'relocated', idx: [2] });
  });
  it('returns null for words that are not there, and for quotations too short to move safely', () => {
    expect(quotes.locate('the child was left alone', P, 1)).toBeNull();
    expect(quotes.locate('no', P, 0)).toBeNull();
  });
});

describe('dates', () => {
  it('reads the usual English and French forms', () => {
    for (const f of ['September 15, 2024', '15 September 2024', '2024-09-15', 'Sept. 15, 2024', '15th day of September, 2024', '15 septembre 2024']) {
      expect([...dates.datesIn(f)]).toEqual(['2024-09-15']);
    }
  });
  it('treats 03/04/2025 as ambiguous', () => {
    expect([...dates.datesIn('03/04/2025', false)]).toEqual([]);
    expect([...dates.datesIn('03/04/2025')].sort()).toEqual(['2025-03-04', '2025-04-03']);
  });
  it('accepts a date stated in the heading above the cited paragraph, and nothing further', () => {
    const H = paras('September 15, 2024 - Police Occurrence', 'Officers attended.', 'Police recorded an argument, not physical.', 'December 9, 2024 - Case note', 'No grounds.');
    expect(dates.support(new Set(['2024-09-15']), [2], H).ok).toBe(true);
    expect(dates.support(new Set(['2024-09-16']), [2], H).ok).toBe(false);
    expect(dates.support(new Set(['2024-09-15']), [4], H).ok).toBe(false);
  });
});

describe('contradiction.classify', () => {
  it('types a difference before anything is called a contradiction', () => {
    expect(CT.classify({ text: 'The visit was on March 3, 2025 at the home.' }, { text: 'The visit was on March 30, 2025 at the home.' }).type).toBe('clerical_error');
    expect(CT.classify({ text: 'On May 1, 2025 the father lived with the mother.' }, { text: 'On October 2, 2025 the father had moved out of the home.' }).type).toBe('changed_circumstances');
    expect(CT.classify({ text: 'In my opinion the home was unsafe.' }, { text: 'I believe the home was safe.' }).type).toBe('opinion_difference');
    expect(CT.classify({ text: 'The child was at school on Monday.', author: 'x' }, { text: 'The child was not at school on Monday.', author: 'x' }).type).toBe('direct_contradiction');
  });
  it('shows only real conflicts as contradictions', () => {
    for (const t of ['different_observation', 'changed_circumstances', 'opinion_difference', 'clerical_error', 'missing_context'] as const) {
      expect(CT.isContradiction(t)).toBe(false);
    }
    expect(CT.isContradiction('direct_contradiction')).toBe(true);
  });
});

describe('questions', () => {
  it('recognises broad questions about the whole case', () => {
    expect(Q.kinds('What exactly is CAS accusing me of?')).toContain('allegations');
    expect(Q.kinds('Did CAS overstep its authority?')).toContain('authority');
    expect(Q.isBroad('Summarize my case')).toBe(true);
    expect(Q.isBroad('What exactly is CAS alleging?')).toBe(true);
    expect(Q.isBroad('What time did the worker arrive on May 3?')).toBe(false);
  });
});

// The three fictional files from the walkthrough (FairFile tests/walkthrough/documents.py), as paragraphs.
const AFFIDAVIT = [
  "ONTARIO COURT OF JUSTICE\nRiverbend Children's Aid Society v. Jordan Avery\nAFFIDAVIT OF TAYLOR BROOKS, sworn March 10, 2026",
  '2. On February 20, 2026, Hillcrest Daycare reported to the Society that Sam had a bruise on his left arm when he arrived at daycare that morning.',
  '7. As of February 26, 2026, Jordan Avery resides with Morgan Lee at 14 Cedar Lane, St. Thomas.',
];
const LETTER = [
  "HILLCREST DAYCARE\nFebruary 21, 2026\nTo: Riverbend Children's Aid Society\nRe: Sam Avery",
  "On February 20, 2026, our staff noticed a bruise on Sam's right forearm during morning drop-off.",
  'Our incident report dated February 20, 2026 is enclosed with this letter.',
  'Please contact the director if you need anything further.',
];
const NOTE = [
  "RIVERBEND CHILDREN'S AID SOCIETY - CASE NOTE\nDate of note: April 15, 2026. Worker: Taylor Brooks.",
  'Jordan Avery and Sam have since moved to 88 Birch Road, St. Thomas.',
  'Morgan Lee no longer lives with the family.',
];
const doc = (id: string, name: string, ps: string[]) => ({ documentId: id, document: name, paragraphs: ps.map((t, i) => ({ id: `${id}${i}`, text: t })) });

describe('the three fictional files', () => {
  it('flags the incident report the letter says is enclosed, and only that', () => {
    const gaps = attachments.missingAttachments([doc('a', 'Affidavit.txt', AFFIDAVIT), doc('l', 'Daycare letter.txt', LETTER), doc('n', 'Case note.txt', NOTE)]);
    expect(gaps).toEqual([expect.objectContaining({ documentId: 'l', sourceId: 'l2', item: 'incident report dated February 20, 2026' })]);
  });
  it('stops flagging it once a matching record is uploaded', () => {
    const report = doc('r', 'Hillcrest incident report.txt', ['HILLCREST DAYCARE INCIDENT REPORT', 'Date: February 20, 2026']);
    expect(attachments.missingAttachments([doc('l', 'Daycare letter.txt', LETTER), report])).toEqual([]);
  });
  it('treats left arm against right forearm, same day, as a real contradiction', () => {
    const d = CT.classify({ text: AFFIDAVIT[1] }, { text: LETTER[1] });
    expect(d.type).toBe('direct_contradiction');
    expect(CT.isContradiction(d.type)).toBe(true);
  });
  it('treats the later move as a change in circumstances, not a contradiction', () => {
    expect(CT.classify({ text: AFFIDAVIT[2] }, { text: NOTE[1] }).type).toBe('changed_circumstances');
    expect(CT.classify({ text: AFFIDAVIT[2] }, { text: NOTE[2] }).type).toBe('changed_circumstances');
  });
});
