import { describe, expect, it } from 'vitest';
import { deleteSession, getSessionWithMessages, listSessions, renameSession } from '../../shared/legal-intelligence/chat-history';
import { handleChatHistory } from '../../functions/api/v2/legal-chat-history';
import type { RestCall } from '../../shared/legal-intelligence/supabase-chat-adapters';

const SESSION = '22222222-2222-4222-8222-222222222222';
const ON = { LEGAL_CHAT_ENABLED: 'true', LEGAL_CHAT_STORE_CONFIRMED: 'true' };
const VERIFIED = async () => ({ status: 'verified' as const, uid: 'uid-owner', email: null, emailVerified: false });

/** A fake REST that records each call and answers from a script keyed by table. */
function fakeRest(answers: Record<string, unknown> = {}) {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const rest: RestCall = async (method, path, body) => {
    calls.push({ method, path, body });
    const key = Object.keys(answers).find((k) => path.startsWith(k));
    return key ? answers[key] : [];
  };
  return { rest, calls };
}

describe('owner scoping (shared chat history)', () => {
  it('every list, read, rename and delete is filtered by the verified uid', async () => {
    const { rest, calls } = fakeRest({ 'chatbot_sessions?select=id,title,case_id,updated_at&user_id': [] });
    await listSessions(rest, 'uid-owner');
    await getSessionWithMessages(rest, 'uid-owner', SESSION);
    await renameSession(rest, 'uid-owner', SESSION, 'New name');
    await deleteSession(rest, 'uid-owner', SESSION);
    for (const c of calls) expect(c.path).toContain('user_id=eq.uid-owner');
  });

  it('does not reveal a session that belongs to someone else', async () => {
    const { rest } = fakeRest({ 'chatbot_sessions?select=id,title': [] });
    expect(await getSessionWithMessages(rest, 'uid-other', SESSION)).toBeNull();
  });

  it('drops professional-only fields from an older stored assistant turn', async () => {
    const { rest } = fakeRest({
      'chatbot_sessions?select=id,title': [{ id: SESSION, title: 'Saved' }],
      'chatbot_messages?select=': [{ id: 'm', role: 'assistant', content: JSON.stringify({
        analysis: { parent_friendly_view: { key_points: ['Public summary'] }, professional_legal_view: { private: 'withhold' } },
      }) }],
    });
    const found = await getSessionWithMessages(rest, 'uid-owner', SESSION);
    expect(found?.messages[0].content).toContain('Public summary');
    expect(found?.messages[0].content).not.toContain('professional_legal_view');
    expect(found?.messages[0].content).not.toContain('withhold');
  });

  it('returns null for a malformed session id without querying', async () => {
    const { rest, calls } = fakeRest();
    expect(await getSessionWithMessages(rest, 'uid-owner', 'not-a-uuid')).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it('reports a rename or delete that matched nothing as not done', async () => {
    const { rest } = fakeRest();
    expect(await renameSession(rest, 'uid-owner', SESSION, 'x')).toBe(false);
    expect(await deleteSession(rest, 'uid-owner', SESSION)).toBe(false);
  });

  it('cuts titles to 60 characters and strips control characters', async () => {
    const { rest, calls } = fakeRest({ 'chatbot_sessions?id=eq': [{ id: SESSION }] });
    await renameSession(rest, 'uid-owner', SESSION, 'a\u0000b' + 'c'.repeat(100));
    const title = (calls[0].body as { title: string }).title;
    expect(Array.from(title)).toHaveLength(60);
    expect(title.startsWith('a b')).toBe(true);
    expect(title).not.toMatch(/\u0000/);
  });
});

describe('route gates and contract', () => {
  const req = (path: string, method = 'GET', body?: unknown) =>
    new Request('https://example.test' + path, { method, body: body === undefined ? undefined : JSON.stringify(body) });

  it('is hidden (404) while the chat flag is off, before any auth call', async () => {
    let authed = false;
    const res = await handleChatHistory(req('/api/v2/legal-chat-history'), { LEGAL_CHAT_ENABLED: 'false' }, {
      authenticate: async () => { authed = true; return { status: 'verified' as const, uid: 'u', email: null, emailVerified: false }; },
    });
    expect(res.status).toBe(404);
    expect(authed).toBe(false);
  });

  it('answers 503 and reads nothing while the store is not confirmed', async () => {
    const { rest, calls } = fakeRest();
    const res = await handleChatHistory(req('/api/v2/legal-chat-history'), { LEGAL_CHAT_ENABLED: 'true' }, { authenticate: VERIFIED, rest });
    expect(res.status).toBe(503);
    expect(calls).toHaveLength(0);
  });

  it('refuses unauthenticated requests with 401', async () => {
    const res = await handleChatHistory(req('/api/v2/legal-chat-history'), ON, { authenticate: async () => ({ status: 'denied' as const }) });
    expect(res.status).toBe(401);
  });

  it('lists sessions for the caller', async () => {
    const { rest } = fakeRest({ 'chatbot_sessions?select=id,title,case_id,updated_at': [{ id: SESSION, title: 'T', case_id: null, updated_at: '2026-12-05T00:00:00Z' }] });
    const res = await handleChatHistory(req('/api/v2/legal-chat-history'), ON, { authenticate: VERIFIED, rest });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ sessions: [{ id: SESSION, title: 'T', caseId: null, updatedAt: '2026-12-05T00:00:00Z' }] });
  });

  it('returns 404 for another user\'s session id', async () => {
    const { rest } = fakeRest();
    const res = await handleChatHistory(req(`/api/v2/legal-chat-history?session=${SESSION}`), ON, { authenticate: VERIFIED, rest });
    expect(res.status).toBe(404);
  });

  it('renames a session with a validated title and rejects an empty one', async () => {
    const { rest } = fakeRest({ 'chatbot_sessions?id=eq': [{ id: SESSION }] });
    const ok = await handleChatHistory(req('/api/v2/legal-chat-history', 'PATCH', { session_id: SESSION, title: 'Renamed' }), ON, { authenticate: VERIFIED, rest });
    expect(ok.status).toBe(200);
    const empty = await handleChatHistory(req('/api/v2/legal-chat-history', 'PATCH', { session_id: SESSION, title: '   ' }), ON, { authenticate: VERIFIED, rest });
    expect(empty.status).toBe(400);
  });

  it('deletes a session the caller owns, and reports 404 when it is not theirs', async () => {
    const owned = fakeRest({ 'chatbot_sessions?id=eq': [{ id: SESSION }] });
    const done = await handleChatHistory(req(`/api/v2/legal-chat-history?session=${SESSION}`, 'DELETE'), ON, { authenticate: VERIFIED, rest: owned.rest });
    expect(done.status).toBe(200);
    const notOwned = fakeRest({ 'chatbot_sessions?id=eq': [] });
    const miss = await handleChatHistory(req(`/api/v2/legal-chat-history?session=${SESSION}`, 'DELETE'), ON, { authenticate: VERIFIED, rest: notOwned.rest });
    expect(miss.status).toBe(404);
  });

  it('answers 405 for methods it does not serve', async () => {
    const res = await handleChatHistory(req('/api/v2/legal-chat-history', 'POST', {}), ON, { authenticate: VERIFIED, rest: fakeRest().rest });
    expect(res.status).toBe(405);
  });
});
