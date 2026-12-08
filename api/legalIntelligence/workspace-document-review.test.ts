import { CASE_SUPPLEMENT_CORPUS, CHARTER_CASE_CORPUS, loadCaseReviewSupplement } from '../../functions/api/_legal-case-review-sources';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import type { D1Like, D1PreparedLike } from '../../shared/legal-intelligence/d1-kb';
import {
  parseWorkspaceReview, workspaceReview,
} from '../../shared/legal-intelligence/workspace-review';
import { createMockLegalModel } from '../../shared/legal-intelligence/llm-port';
import { handleDocumentReview, reserveDocumentReview } from '../../functions/api/v2/legal-chat-document-review';
import { EXPANDED_REVIEWED_CORPUS_VERSION, loadLegalKnowledgeBase, REVIEWED_CORPUS_VERSION } from '../../functions/api/v2/legal-chat';

const quote1 = 'The worker wrote that the parent missed a visit.';
const quote2 = 'The visit log marks that visit as attended.';
const sample = { question: 'Do these statements agree?', documents: [
  { name: 'Synthetic affidavit.txt', text: quote1 },
  { name: 'Synthetic visit log.txt', text: quote2 },
] };
const supported = {
  answer: 'The accounts differ: the worker says the visit was missed [D1:P1], but the log says it took place [D2:P1].',
  points: [
    { label: 'allegation', text: 'The worker says the visit was missed.', source: 'D1:P1', quote: quote1 },
    { label: 'conflict', text: 'The visit log says the parent attended.', source: 'D2:P1', quote: quote2 },
  ],
  law: [], nextStep: { action: 'Get the full visit log for the date in question.', why: 'The two records disagree about what happened [D1:P1] [D2:P1].' },
  ahead: { question: 'Does the affidavit prove the visit was missed?', answer: 'No. It records the worker’s account [D1:P1]. The visit log shows a different account [D2:P1].' },
};

function testD1() {
  const db = new DatabaseSync(':memory:');
  for (const name of ['0001_init.sql', 'seed-on-cyfsa-part-v-starter-2026-12-06.sql', '0002_workspace_review_budget.sql', 'seed-on-case-review-supplement-2026-12-07.sql', 'seed-ca-charter-scc-child-protection-2026-12-07.sql'])
    db.exec(readFileSync(new URL('../../d1/legal-kb/' + name, import.meta.url), 'utf8'));
  const prepare = (sql: string, params: unknown[] = []): D1PreparedLike => ({
    bind: (...v: unknown[]) => prepare(sql, v),
    async all<T>() { return { results: db.prepare(sql).all(...params as never[]) as T[] }; },
    async first<T>() { return (db.prepare(sql).get(...params as never[]) as T | undefined) ?? null; },
    async run() { return db.prepare(sql).run(...params as never[]); },
  });
  const binding: D1Like = { prepare, async batch() { throw new Error('unexpected batch'); } };
  return { binding, db };
}

describe('case document review', () => {
  it('keeps the two binding SCC authorities separate from the Ontario rules and rejects tampered laws', async () => {
    const data = testD1();
    try {
      const rows = await loadCaseReviewSupplement(data.binding);
      expect(rows).toHaveLength(16);
      const index = rows!.findIndex(r => r.authority_id === 'ca_scc_klw_2000_scc_48') + 1;
      const id = `L${index}`;
      const { model } = createMockLegalModel(JSON.stringify({ ...supported, law: [id], ahead: {
        question: 'Does this establish a universal deadline?',
        answer: `No. The judgment concerns Manitoba and prompt review, not a single Ontario deadline [${id}].`,
      } }));
      const response = await workspaceReview(parseWorkspaceReview(sample), rows!, model);
      expect(response.legalSources[0]).toMatchObject({
        section: expect.stringContaining('2000 SCC 48'),
        url: 'https://decisions.scc-csc.ca/scc-csc/scc-csc/en/item/1812/index.do',
        kind: expect.stringContaining('binding legal principles'),
      });
      data.db.prepare("UPDATE sections SET text='tampered' WHERE authority_id='ca_scc_klw_2000_scc_48'").run();
      expect(await loadCaseReviewSupplement(data.binding)).toBeNull();
    } finally { data.db.close(); }
  });

  it('uses selected documents without sending their filenames to the model, and makes exact quotes traceable', async () => {
    const data = testD1();
    try {
      const kb = await loadLegalKnowledgeBase({ LEGAL_KB_DB: data.binding, LEGAL_CHAT_VERIFIED_CORPUS_VERSION: REVIEWED_CORPUS_VERSION });
      const { model, calls } = createMockLegalModel(JSON.stringify(supported));
      const answer = await workspaceReview(parseWorkspaceReview(sample), kb!.rows, model);
      expect(calls[0].system).toContain('Grade 8');
      expect(calls[0].system).toContain('senior Ontario child-protection defence counsel');
      expect(calls[0].user).toContain(quote1);
      expect(calls[0].user).not.toContain('Synthetic affidavit.txt');
      expect(answer.answer).toContain('[D2:P1]');
      expect(answer.points[0]).toEqual(expect.objectContaining({
        document: 'Synthetic affidavit.txt', location: 'D1:P1 (extracted paragraph 1)', quote: quote1,
        label: 'Allegation, not a finding',
      }));
      expect(answer.disclaimer).toContain('not your lawyer');
      expect(answer.nextStep.action).toBe('Get the full visit log for the date in question.');
      expect(answer.ahead.answer).toContain('The visit log shows a different account');
    } finally { data.db.close(); }
  });

  it.each([
    { ...supported, answer: 'I am your lawyer and will get a result [D1:P1].' },
    { ...supported, points: [{ ...supported.points[0], quote: 'The court found every claim to be true.' }] },
    { ...supported, points: [{ ...supported.points[0], label: 'court_language' }] },
    { ...supported, answer: 'Section 1000 settles this [D1:P1].' },
    { ...supported, answer: 'The court found the parent missed a visit [D1:P1].' },
    { ...supported, answer: 'Your deadline is December 12, 2026 [D1:P1].' },
    { ...supported, answer: 'The worker says the parent missed a visit [D3:P1].' },
    { ...supported, law: ['L78'] },
    { ...supported, nextStep: { action: 'Ignore the court order.', why: 'There is no need to follow it.' } },
  ])('withholds unsourced, misleading, or invented output', async (output) => {
    const { model } = createMockLegalModel(JSON.stringify(output));
    await expect(workspaceReview(parseWorkspaceReview(sample), [], model))
      .rejects.toMatchObject({ code: 'CASE_REVIEW_COULD_NOT_VERIFY' });
  });

  it('answers a case-process question without uploading files or requiring a document quote', async () => {
    const data = testD1();
    try {
      const rows = (await loadCaseReviewSupplement(data.binding))!;
      const i = rows.findIndex(r => r.section_number.startsWith('Rule '));
      expect(i).toBeGreaterThanOrEqual(0);
      const ref = `L${i + 1}`;
      const answer = { ...supported, answer: `Court procedure and deadlines can depend on the step in the case [${ref}].`,
        points: [], law: [ref],
        nextStep: { action: 'Put the hearing notice and current order together.', why: 'They identify what the hearing is about.' },
        ahead: { question: 'What if the papers do not match?', answer: 'Bring both copies to duty counsel and show them the difference.' } };
      const good = createMockLegalModel(JSON.stringify(answer));
      const general = await workspaceReview(parseWorkspaceReview({ question: 'What should I bring to my hearing?', documents: [] }), rows, good.model);
      expect(general.answer).toMatch(/^General information, not a finding about your case/);
      expect(general.points).toEqual([]);
      expect(general.legalSources).toHaveLength(1);
      expect(JSON.parse(good.calls[0].user).documents).toEqual([]);
      const beyondFiles = await workspaceReview(parseWorkspaceReview(sample), rows, good.model);
      expect(beyondFiles.answer).toBe(general.answer);
      const wrong = createMockLegalModel(JSON.stringify({ ...answer, answer: `The court ordered visits in your case [${ref}].` }));
      await expect(workspaceReview(parseWorkspaceReview(sample), rows, wrong.model))
        .rejects.toMatchObject({ code: 'CASE_REVIEW_COULD_NOT_VERIFY' });
    } finally { data.db.close(); }
  });

  it('discusses two saved Analyzer summaries without turning them into case evidence', async () => {
    const input = parseWorkspaceReview({ question: 'What did my analysis flag across both files?', documents: [
      { name: 'First report.txt', text: '', analysisNotes: ['The earlier analysis flagged a missing service record.'] },
      { name: 'Second report.txt', text: 'The fictional visit log checks off both visits.', analysisNotes: ['The earlier analysis flagged the need to compare the dates.'] },
    ] });
    const prior = { ...supported, answer: 'The earlier analysis flagged a missing service record [A1] and suggested comparing the dates [A2].',
      law: [], points: [],
      nextStep: { action: 'Put the original records next to each other.', why: 'You can check the analysis against both original files.' },
      ahead: { question: 'Do those notes prove anything?', answer: 'No. These are earlier automated notes, not evidence.' } };
    const m = createMockLegalModel(JSON.stringify(prior));
    const result = await workspaceReview(input, [], m.model);
    expect(result.answer).toMatch(/^Discussion of saved Analyzer notes, not a finding/);
    expect(result.analysisSources).toEqual([{ id: 'A1', document: 'First report.txt' }, { id: 'A2', document: 'Second report.txt' }]);
    const user = JSON.parse(m.calls[0].user);
    expect(user.analysis_notes_not_evidence).toHaveLength(2);
    expect(user.documents.map((doc: { id: string }) => doc.id)).toEqual(['D2:P1']);
    expect(m.calls[0].user).not.toContain('First report.txt');
    const bad = createMockLegalModel(JSON.stringify({ ...prior, answer: 'The court found the notice was late [A1].' }));
    await expect(workspaceReview(input, [], bad.model)).rejects.toMatchObject({ code: 'CASE_REVIEW_COULD_NOT_VERIFY' });
  });

  it('rejects excess selected text without silently dropping it', () => {
    expect(() => parseWorkspaceReview({ ...sample, documents: [
      { name: 'first', text: 'a'.repeat(50_000) }, { name: 'second', text: 'b'.repeat(41_000) },
    ] })).toThrow('CASE_REVIEW_TOO_LARGE');
  });

  it('atomically limits total and per-account reservations, storing no raw account IDs or case material', async () => {
    const data = testD1();
    try {
      const when = new Date('2026-12-07T00:05:00Z');
      const secret = 'synthetic-secret-which-is-long-enough';
      const results = await Promise.all(Array.from({ length: 5 }, () =>
        reserveDocumentReview(data.binding, 'synthetic-user-A', secret, 60, 60, 1, when),
      ));
      expect(results.filter(Boolean)).toHaveLength(1);
      expect(await reserveDocumentReview(data.binding, 'synthetic-user-B', secret, 60, 60, 2, when)).toBe(true);
      expect(await reserveDocumentReview(data.binding, 'synthetic-user-C', secret, 60, 60, 2, when)).toBe(false);
      expect(await reserveDocumentReview(data.binding, 'synthetic-user-C', secret, 60, 60, 2, new Date('2026-12-31T23:59:00Z'))).toBe(false);
      expect(await reserveDocumentReview(data.binding, 'synthetic-user-C', secret, 60, 60, 2, new Date('2027-01-01T00:00:00Z'))).toBe(true);
      const stored = JSON.stringify(data.db.prepare('SELECT * FROM workspace_legal_review_budget').all());
      expect(stored).not.toContain('synthetic-user');
      expect(stored).not.toContain('synthetic-secret');
      expect(stored).not.toContain(quote1);
    } finally { data.db.close(); }
  });

  it('does not reach a provider with the feature disabled or with an unverified email', async () => {
    const fetcher = vi.fn<typeof fetch>();
    const req = new Request('https://example.test/api/v2/legal-chat-document-review', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(sample),
    });
    expect((await handleDocumentReview(req, {}, { fetcher })).status).toBe(404);
    expect((await handleDocumentReview(req, { LEGAL_CHAT_CASE_REVIEW_ENABLED: 'true' }, {
      fetcher, authenticate: async () => ({ status: 'verified', email: 'x@example.test', emailVerified: false, uid: 'synthetic-user' }),
    })).status).toBe(401);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([REVIEWED_CORPUS_VERSION, EXPANDED_REVIEWED_CORPUS_VERSION])(
    'keeps the same case corpus and spend guard for general scope %s', async (verifiedGeneralVersion) => {
    const data = testD1();
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ input_tokens: 2000 }))
      .mockResolvedValueOnce(Response.json({ stop_reason: 'end_turn', model: 'claude-sonnet-5',
        content: [{ type: 'text', text: JSON.stringify(supported) }] }));
    const env = { LEGAL_CHAT_CASE_REVIEW_ENABLED: 'true', LEGAL_CHAT_VERIFIED_CORPUS_VERSION: verifiedGeneralVersion,
      LEGAL_CHAT_CASE_REVIEW_CORPUS_VERSION: CASE_SUPPLEMENT_CORPUS,
      LEGAL_CHAT_CASE_REVIEW_CHARTER_CORPUS_VERSION: CHARTER_CASE_CORPUS,
      LEGAL_CHAT_CASE_REVIEW_MODE: 'pilot', LEGAL_CHAT_CASE_REVIEW_PILOT_UID: 'synthetic',
      LEGAL_CHAT_CASE_REVIEW_PILOT_UTC_DAY: new Date().toISOString().slice(0, 10),
      LEGAL_CHAT_CASE_REVIEW_DAILY_US_CENTS: '30', LEGAL_CHAT_CASE_REVIEW_MONTHLY_US_CENTS: '30', LEGAL_CHAT_CASE_REVIEW_USER_DAILY_TURNS: '1',
      LEGAL_CHAT_CASE_REVIEW_BUDGET_SECRET: 'synthetic-secret-which-is-long-enough', ANTHROPIC_API_KEY: 'fake',
      LEGAL_KB_DB: data.binding,
    };
    const req = () => new Request('https://example.test/api/v2/legal-chat-document-review', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(sample),
    });
    const deps = { fetcher, authenticate: async () => ({ status: 'verified' as const, email: 'x@example.test', emailVerified: true, uid: 'synthetic' }) };
    try {
      expect((await handleDocumentReview(req(), { ...env, AI_EMERGENCY_STOP: 'true' }, deps)).status).toBe(503);
      expect((await handleDocumentReview(req(), { ...env, LEGAL_CHAT_CASE_REVIEW_MONTHLY_US_CENTS: undefined }, deps)).status).toBe(503);
      expect(fetcher).not.toHaveBeenCalled();
      const result = await handleDocumentReview(req(), env, deps);
      expect(result.status).toBe(200);
      expect(await result.json()).toMatchObject({ answer: supported.answer });
      expect((await handleDocumentReview(req(), env, deps)).status).toBe(429);
      expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
        'https://api.anthropic.com/v1/messages/count_tokens', 'https://api.anthropic.com/v1/messages',
      ]);
      expect(fetcher.mock.calls[1][1]?.body).toContain('"max_tokens":2000');
      expect(fetcher.mock.calls[1][1]?.body).not.toContain('Synthetic affidavit.txt');
    } finally { data.db.close(); }
  });
});
