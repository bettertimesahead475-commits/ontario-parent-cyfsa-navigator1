import { describe, expect, it } from 'vitest';
import { createSupabaseCaseProvider, createSupabaseChatbotStore, type RestCall } from '../../shared/legal-intelligence/supabase-chat-adapters';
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
  it('filters by the verified uid inside the query', async () => {
    const { rest, calls } = fakeRest([[{ id: CASE, accounts: { firebase_uid: 'uid-a' } }]]);
    const c = await createSupabaseCaseProvider(rest).getCase(CASE, { uid: 'uid-a' });
    expect(c).toEqual({ id: CASE, ownerId: 'uid-a', documentText: null, analyzerFindings: [] });
    expect(calls[0].path).toContain('accounts.firebase_uid=eq.uid-a');
    expect(calls[0].path).toContain(`id=eq.${CASE}`);
  });

  it('returns null when no row is owned by the caller', async () => {
    const { rest } = fakeRest([[]]);
    expect(await createSupabaseCaseProvider(rest).getCase(CASE, { uid: 'uid-b' })).toBeNull();
  });

  it('returns null for a malformed case id without querying', async () => {
    const { rest, calls } = fakeRest();
    expect(await createSupabaseCaseProvider(rest).getCase('bad', { uid: 'uid-a' })).toBeNull();
    expect(calls).toHaveLength(0);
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
