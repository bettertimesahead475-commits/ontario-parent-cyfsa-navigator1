import { describe, expect, it } from 'vitest';
import type { CaseFinding } from '../../shared/legal-intelligence/chat-service';
import {
  detectContradictions,
  flattenAssessment,
  labelFromBasis,
  planTargetedReanalysis,
} from '../../shared/legal-intelligence/case-analysis';
import { createSupabaseCaseProvider, type RestCall } from '../../shared/legal-intelligence/supabase-chat-adapters';

const base: CaseFinding = {
  id: 'x', summary: 's', label: 'ORIGINAL_EVIDENCE', analysisMode: 'basic', documentId: 'd1', pageNumber: 1,
  quote: null, eventDate: '2026-01-05', origin: 'analysis_item',
};
const f = (over: Partial<CaseFinding>): CaseFinding => ({ ...base, ...over });

describe('labelFromBasis', () => {
  it('maps each assessment basis to its provenance label', () => {
    expect(labelFromBasis('allegation')).toBe('ALLEGATION');
    expect(labelFromBasis('verified')).toBe('ORIGINAL_EVIDENCE');
    expect(labelFromBasis('disputed')).toBe('DISPUTED_STATEMENT');
    expect(labelFromBasis('judicial')).toBe('JUDICIAL_FINDING');
    expect(labelFromBasis('legal_concern')).toBe('AI_INTERPRETATION');
    expect(labelFromBasis('analysis')).toBe('AI_INTERPRETATION');
  });

  it('treats an unknown basis as analyzer reasoning, never as fact or judicial', () => {
    expect(labelFromBasis('verified_fact')).toBe('AI_INTERPRETATION');
    expect(labelFromBasis('')).toBe('AI_INTERPRETATION');
  });
});

describe('flattenAssessment', () => {
  it('labels points by basis, keeps the category and first source, and marks the origin', () => {
    const out = flattenAssessment({
      court_orders: [{ text: 'Order made on 2026-02-01', basis: 'judicial', sources: ['doc-order'] }],
      allegations: [{ text: 'Parent did not attend', basis: 'allegation', sources: ['doc-a', 'doc-b'], quote: 'did not attend' }],
    });
    expect(out.map((p) => [p.label, p.documentId, p.origin])).toEqual([
      ['JUDICIAL_FINDING', 'doc-order', 'final_assessment'],
      ['ALLEGATION', 'doc-a', 'final_assessment'],
    ]);
    expect(out[1].quote).toBe('did not attend');
    expect(out[0].summary).toBe('[court_orders] Order made on 2026-02-01');
  });

  it('skips malformed points and tolerates a malformed report', () => {
    expect(flattenAssessment(null)).toEqual([]);
    expect(flattenAssessment(['not', 'an', 'object'])).toEqual([]);
    const out = flattenAssessment({ allegations: [null, { basis: 'allegation' }, { text: 'ok', basis: 'verified' }], rights_concerns: 'nope' });
    expect(out).toHaveLength(1);
    expect(out[0].summary).toContain('ok');
  });

  it('caps the number of findings', () => {
    const many = { allegations: Array.from({ length: 500 }, (_, i) => ({ text: `p${i}`, basis: 'allegation' })) };
    expect(flattenAssessment(many, 200)).toHaveLength(200);
  });
});

describe('detectContradictions', () => {
  it('flags two accounts of the same date from different documents with different wording', () => {
    const out = detectContradictions([
      f({ id: 'a', documentId: 'affidavit-a', summary: 'Notice given by phone' }),
      f({ id: 'b', documentId: 'affidavit-b', summary: 'Notice given in writing' }),
    ]);
    expect(out).toEqual([expect.objectContaining({ left: 'a', right: 'b', eventDate: '2026-01-05' })]);
  });

  it('does not flag the same document, identical wording, missing dates, or judicial findings', () => {
    expect(detectContradictions([f({ id: 'a', summary: 'x' }), f({ id: 'b', summary: 'y' })])).toEqual([]);
    expect(detectContradictions([f({ id: 'a', documentId: '1', summary: 'same' }), f({ id: 'b', documentId: '2', summary: 'same' })])).toEqual([]);
    expect(detectContradictions([f({ id: 'a', eventDate: null, documentId: '1' }), f({ id: 'b', eventDate: null, documentId: '2' })])).toEqual([]);
    expect(detectContradictions([
      f({ id: 'a', documentId: '1', label: 'JUDICIAL_FINDING', summary: 'x' }),
      f({ id: 'b', documentId: '2', label: 'ORIGINAL_EVIDENCE', summary: 'y' }),
    ])).toEqual([]);
  });

  it('stays bounded on large input', () => {
    const many = Array.from({ length: 400 }, (_, i) => f({ id: `i${i}`, documentId: `d${i}`, summary: `s${i}` }));
    expect(detectContradictions(many).length).toBeLessThanOrEqual(100);
  });
});

describe('planTargetedReanalysis', () => {
  const doc = { id: 'doc-1', deleted: false, hasText: true, ownerAccountId: 'acct-a' };
  it('plans only the caller\'s own live document with text, and says it costs money', () => {
    const p = planTargetedReanalysis(doc, 'acct-a');
    expect(p).toMatchObject({ ok: true, documentId: 'doc-1' });
    expect(p.ok && p.costNotice).toContain('confirms');
  });
  it('refuses missing, other-account, deleted and text-less documents', () => {
    expect(planTargetedReanalysis(null, 'acct-a')).toEqual({ ok: false, reason: 'NOT_FOUND' });
    expect(planTargetedReanalysis(doc, 'acct-b')).toEqual({ ok: false, reason: 'NOT_OWNER' });
    expect(planTargetedReanalysis({ ...doc, deleted: true }, 'acct-a')).toEqual({ ok: false, reason: 'DELETED' });
    expect(planTargetedReanalysis({ ...doc, hasText: false }, 'acct-a')).toEqual({ ok: false, reason: 'NO_TEXT' });
  });
});

describe('case reader includes the saved final assessment', () => {
  it('adds assessment points after the analysis items', async () => {
    const matter = { id: '11111111-1111-4111-8111-111111111111', account_id: '55555555-5555-4555-8555-555555555555', accounts: { firebase_uid: 'uid-a' } };
    const calls: string[] = [];
    const responses: unknown[] = [[matter], [], [{ report: { sections: { allegations: [{ text: 'Claim', basis: 'allegation', sources: ['doc-a'] }] } } }]];
    const rest: RestCall = async (_m, path) => {
      calls.push(path);
      return responses.shift() ?? [];
    };
    const c = await createSupabaseCaseProvider(rest).getCase(matter.id, { uid: 'uid-a' });
    expect(c?.analyzerFindings.map((x) => [x.label, x.origin])).toEqual([['ALLEGATION', 'final_assessment']]);
    expect(calls[2]).toContain('status=in.(completed,generated)');
    expect(calls[2]).toContain(`account_id=eq.${matter.account_id}`);
  });
});
