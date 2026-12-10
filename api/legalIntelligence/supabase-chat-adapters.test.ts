import { describe, expect, it } from 'vitest';
import { createSupabaseCaseProvider, createSupabaseChatbotStore, labelFinding, type RestCall } from '../../shared/legal-intelligence/supabase-chat-adapters';
import { handleLegalChat } from '../../shared/legal-intelligence/chat-service';
import golden from '../../shared/legal-intelligence/fixtures/retrieval.golden.json';
import type { SectionRow } from '../../shared/legal-intelligence/retrieval';

type Call = { method: string; path: string; body?: unknown; prefer?: string };
function fakeRest(responses: Array<unknown | Error> = []): { rest: RestCall; calls: Call[] } {
  const calls: Call[] = [];
  const rest: RestCall = async (method, path, body, prefer) => {
    calls.push({ method, path, body, prefer });
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return next === undefined ? [] : next;
  };
  return { rest, calls };
}

const SESSION = '33333333-3333-4333-8333-333333333333';
const CASE = '11111111-1111-4111-8111-111111111111';

describe('createSupabaseChatbotStore', () => {
  it('reads a session by id with the id encoded in the query', async () => {
    const { rest, calls } = fakeRest([[{ id: SESSION, user_id: 'uid-a', case_id: null }]]);
    const s = await createSupabaseChatbotStore(rest).getSession(SESSION);
    expect(s).toEqual({ id: SESSION, userId: 'uid-a', caseId: null });
    expect(calls[0].method).toBe('GET');
    expect(calls[0].path).toContain(`chatbot_sessions?select=id,user_id,case_id&id=eq.${SESSION}`);
  });

  it('returns null without a query for a malformed session id', async () => {
    const { rest, calls } = fakeRest();
    expect(await createSupabaseChatbotStore(rest).getSession("x&select=*")).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it('throws on a non-array database response rather than treating it as "not found"', async () => {
    const { rest } = fakeRest([{ message: 'relation does not exist' }]);
    await expect(createSupabaseChatbotStore(rest).getSession(SESSION)).rejects.toThrow('UNEXPECTED_DATABASE_RESPONSE');
  });

  it('reads only the latest message for the verified user and does not reuse context after an interrupted turn', async () => {
    const { rest, calls } = fakeRest([
      [{ role: 'assistant', content: '{"reviewed_general":{"version":1,"topic":"88"}}' }],
      [{ role: 'user', content: 'private text never used as a topic' }],
    ]);
    const store = createSupabaseChatbotStore(rest);
    expect(await store.getLatestGeneralAssistantContent!(SESSION, 'uid+owner')).toContain('"topic":"88"');
    expect(await store.getLatestGeneralAssistantContent!(SESSION, 'uid+owner')).toBeNull();
    expect(await store.getLatestGeneralAssistantContent!('unknown', 'uid+owner')).toBeNull();
    expect(calls).toHaveLength(2);
    expect(calls[0].path).toBe(`chatbot_messages?select=role,content&session_id=eq.${SESSION}&user_id=eq.uid%2Bowner&order=created_at.desc,id.desc&limit=1`);
  });

  it('creates a session with a representation return and the verified user id', async () => {
    const { rest, calls } = fakeRest([[{ id: SESSION, user_id: 'uid-a', case_id: null }]]);
    const s = await createSupabaseChatbotStore(rest).createSession({ userId: 'uid-a', caseId: null, title: 'Hi' });
    expect(s.id).toBe(SESSION);
    expect(calls[0].prefer).toBe('return=representation');
    expect(calls[0].body).toEqual([{ user_id: 'uid-a', case_id: null, title: 'Hi' }]);
  });

  it('writes messages and usage to the chatbot tables only', async () => {
    const { rest, calls } = fakeRest();
    const store = createSupabaseChatbotStore(rest);
    await store.appendMessage({ sessionId: SESSION, userId: 'uid-a', role: 'user', mode: null, content: 'q', promptInjectionDetected: true });
    await store.recordUsage({ userId: 'uid-a', sessionId: SESSION, feature: 'legal_chat_engine_v1', inputTokens: 0, outputTokens: 0 });
    expect(calls.map((c) => c.path)).toEqual(['chatbot_messages', 'chatbot_usage_metrics']);
    expect(calls[0].body).toEqual([{ session_id: SESSION, user_id: 'uid-a', role: 'user', mode: null, content: 'q', prompt_injection_detected: true }]);
    expect(calls.every((c) => c.method === 'POST' && c.prefer === 'return=minimal')).toBe(true);
  });
});

describe('createSupabaseCaseProvider', () => {
  const ACCOUNT = '55555555-5555-4555-8555-555555555555';
  const matter = { id: CASE, account_id: ACCOUNT, accounts: { firebase_uid: 'uid-a' } };
  const doc = (id: string, name: string, path: string | null) => ({ id, filename: name, text_storage_path: path });
  const item = (over: Record<string, unknown>) => ({
    id: 'i-1', kind: 'EVENT', title: 'Visit', description: 'Worker visited', quote: null, verification: 'ANALYZER_ASSERTION',
    page_number: null, analysis_mode: 'basic', document_id: null, parent_note: null, ...over,
  });

  it('filters the matter by the verified uid inside the query', async () => {
    const { rest, calls } = fakeRest([[matter], []]);
    await createSupabaseCaseProvider(rest).getCase(CASE, { uid: 'uid-a' });
    expect(calls[0].path).toContain('accounts.firebase_uid=eq.uid-a');
    expect(calls[0].path).toContain('accounts.status=eq.active');
    expect(calls[0].path).toContain(`id=eq.${CASE}`);
  });

  it('returns null for a caller with neither ownership nor an accepted grant, and reads no case data', async () => {
    // owner lookup: none; candidate lookup: none. No document, item or assessment is read.
    const { rest, calls } = fakeRest([[], []]);
    expect(await createSupabaseCaseProvider(rest).getCase(CASE, { uid: 'uid-b' })).toBeNull();
    expect(calls).toHaveLength(2);
    expect(calls.some((c) => c.path.includes('navigator_case_documents') || c.path.includes('navigator_case_items'))).toBe(false);
  });

  it('lets an invited reviewer with an accepted, unrevoked grant read the case, marked as a reviewer read', async () => {
    const REVIEWER_ACCOUNT = '66666666-6666-4666-8666-666666666666';
    const OWNER_ACCOUNT = '55555555-5555-4555-8555-555555555555';
    const { rest } = fakeRest([
      [],                                                                                   // owner lookup
      [{ id: CASE, account_id: OWNER_ACCOUNT, accounts: { firebase_uid: 'uid-owner' } }],   // candidate matter
      [{ id: REVIEWER_ACCOUNT, status: 'active' }],                                         // caller account
      [{ role: 'REVIEWER' }],                                                               // membership
      [{ id: 'grant-1' }],                                                                  // accepted, unrevoked grant
      [], [], [],                                                                           // documents, items, assessments
    ]);
    const snap = await createSupabaseCaseProvider(rest).getCase(CASE, { uid: 'uid-reviewer' });
    expect(snap?.accessedAs).toBe('INVITED_REVIEWER');
    expect(snap?.ownerId).toBe('uid-owner');
  });

  it('refuses a reviewer whose grant is no longer accepted or active', async () => {
    const REVIEWER_ACCOUNT = '66666666-6666-4666-8666-666666666666';
    const OWNER_ACCOUNT = '55555555-5555-4555-8555-555555555555';
    const { rest } = fakeRest([
      [],
      [{ id: CASE, account_id: OWNER_ACCOUNT, accounts: { firebase_uid: 'uid-owner' } }],
      [{ id: REVIEWER_ACCOUNT, status: 'active' }],
      [{ role: 'REVIEWER' }],
      [],                                                                                   // no accepted, unrevoked grant
    ]);
    expect(await createSupabaseCaseProvider(rest).getCase(CASE, { uid: 'uid-reviewer' })).toBeNull();
  });

  it('returns null for a malformed case id without querying', async () => {
    const { rest, calls } = fakeRest();
    expect(await createSupabaseCaseProvider(rest).getCase('bad', { uid: 'uid-a' })).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it('reads document text only for the owner account and matter, skipping deleted or missing objects', async () => {
    const { rest, calls } = fakeRest([[matter], [doc('d1', 'affidavit.pdf', 'k/1.txt'), doc('d2', 'gone.pdf', 'k/2.txt'), doc('d3', 'none.txt', null)], []]);
    const objects = {
      get: async (key: string) => (key === 'k/1.txt' ? new Response('Worker said the notice was late.') : null),
    };
    const c = await createSupabaseCaseProvider(rest, objects).getCase(CASE, { uid: 'uid-a' });
    expect(c?.documentText).toBe('[Document: affidavit.pdf]\nWorker said the notice was late.');
    expect(calls[1].path).toContain(`account_id=eq.${ACCOUNT}`);
    expect(calls[1].path).toContain('deleted_at=is.null');
  });

  it('caps the total document text', async () => {
    const big = 'x'.repeat(150_000);
    const { rest } = fakeRest([[matter], [doc('d1', 'a.txt', 'k/a'), doc('d2', 'b.txt', 'k/b')], []]);
    const objects = { get: async () => new Response(big) };
    const c = await createSupabaseCaseProvider(rest, objects).getCase(CASE, { uid: 'uid-a' });
    expect(c?.documentText?.length).toBeLessThanOrEqual(200_000);
    expect(c?.documentText).toContain('[Document: a.txt]');
    expect(c?.documentText).not.toContain('[Document: b.txt]');
  });

  it('labels findings by provenance: allegations, verified quotes, parent notes and analyzer assertions', async () => {
    const rows = [
      item({ id: 'a', kind: 'ALLEGATION', verification: 'VERBATIM_IN_DOCUMENT', quote: 'the parent hit the child', page_number: 3, document_id: 'd1' }),
      item({ id: 'b', kind: 'EVENT', verification: 'VERBATIM_IN_DOCUMENT', quote: 'Visit on 5 Jan', page_number: 1, document_id: 'd1', analysis_mode: 'deep' }),
      item({ id: 'c', kind: 'LEGAL_CHECK', verification: 'ANALYZER_ASSERTION' }),
      item({ id: 'd', kind: 'EVENT', verification: 'VERBATIM_IN_DOCUMENT', parent_note: 'The date was wrong' }),
    ];
    const { rest } = fakeRest([[matter], rows]);
    const c = await createSupabaseCaseProvider(rest).getCase(CASE, { uid: 'uid-a' });
    expect(c?.analyzerFindings.map((f) => [f.id, f.label])).toEqual([
      ['a', 'ALLEGATION'],
      ['b', 'ORIGINAL_EVIDENCE'],
      ['c', 'AI_INTERPRETATION'],
      ['d', 'PARENT_NOTE'],
    ]);
    expect(c?.analyzerFindings[1]).toMatchObject({ analysisMode: 'deep', pageNumber: 1, documentId: 'd1', quote: 'Visit on 5 Jan' });
  });

  it('never labels a stored finding as a judicial finding', () => {
    expect(labelFinding({ kind: 'EVENT', verification: 'VERBATIM_IN_DOCUMENT' })).not.toBe('JUDICIAL_FINDING');
    expect(labelFinding({ kind: 'COURT_FILE_NUMBER', verification: 'ANALYZER_ASSERTION' })).toBe('AI_INTERPRETATION');
  });
});

describe('adapters through handleLegalChat', () => {
  const rows = golden.rows as unknown as SectionRow[];
  const authorityCitations = golden.authority_citations as unknown as string[];

  it('a database failure during persistence returns 503 and does not report success', async () => {
    const { rest } = fakeRest([[], Error('db down')]);
    const r = await handleLegalChat({ uid: 'uid-a' }, { query: 'What is a protection application?' }, {
      rows,
      authorityCitations,
      today: '2026-12-04',
      cases: createSupabaseCaseProvider(fakeRest().rest),
      store: createSupabaseChatbotStore(rest),
    });
    expect(r.status).toBe(503);
    expect(r.body).toEqual({ error: 'CHATBOT_STORE_UNAVAILABLE' });
  });
});
