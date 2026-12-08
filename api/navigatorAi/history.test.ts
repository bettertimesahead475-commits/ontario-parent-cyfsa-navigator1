import { describe, expect, it } from 'vitest';
import { onRequest as historyRoute } from '../../functions/api/v2/navigator-history';
import { groupSessions, searchTerm, titleFromMessage, toHistoryMessages } from '../../shared/navigator-ai/history';
import { prepareNavigatorTurn, savedAssistantContent, streamNavigatorTurn, SUPERSEDED_MODE, type NavigatorDeps } from '../../shared/navigator-ai/orchestrator';
import type { RestCall } from '../../shared/legal-intelligence/supabase-chat-adapters';
import { baseDeps, collector, memoryStore, scriptedModel, UID } from './helpers';

const OTHER = 'other-user';
const S1 = '11111111-1111-4111-8111-111111111111';
const S2 = '22222222-2222-4222-8222-222222222222';
const S3 = '33333333-3333-4333-8333-333333333333';
const ON = { NAVIGATOR_CHAT_ENABLED: 'true', LEGAL_CHAT_STORE_CONFIRMED: 'true' };
const verified = (uid = UID) => async () => ({ status: 'verified' as const, uid, email: null, emailVerified: true });

type Row = Record<string, any>;
/** A tiny PostgREST stand-in: eq, ilike, in and or(mode) filters, ordering by updated_at/created_at. */
function fakeDb() {
  const sessions: Row[] = [
    { id: S1, user_id: UID, title: 'Court date questions', case_id: 'case-1', updated_at: '2026-12-08T10:00:00Z' },
    { id: S2, user_id: UID, title: 'Old legal chat', case_id: null, updated_at: '2026-11-01T10:00:00Z' },
    { id: S3, user_id: OTHER, title: 'Someone else', case_id: null, updated_at: '2026-12-08T11:00:00Z' },
  ];
  const messages: Row[] = [
    { id: 'a', session_id: S1, user_id: UID, role: 'user', mode: 'navigator', content: 'When is my hearing about access?', created_at: '1' },
    { id: 'b', session_id: S1, user_id: UID, role: 'assistant', mode: SUPERSEDED_MODE, content: savedAssistantContent({ text: 'Old draft', route: {}, sources: [], incomplete: false }), created_at: '2' },
    { id: 'c', session_id: S1, user_id: UID, role: 'assistant', mode: 'navigator:legal', content: savedAssistantContent({ text: 'Check your notice [S1].', route: {}, sources: [{ label: 'S1', citation: 'CYFSA s. 90', title: 'Hearings', sourceUrl: 'https://www.ontario.ca/laws/statute/17c14', effectiveDate: null } as any], incomplete: false }), created_at: '3' },
    { id: 'd', session_id: S2, user_id: UID, role: 'user', mode: null, content: 'What is a plan of care?', created_at: '1' },
    { id: 'e', session_id: S2, user_id: UID, role: 'assistant', mode: 'legal', content: JSON.stringify({ analysis: { parent_friendly_view: { what_this_means_for_you: 'A plan of care is a written agreement.', key_points: ['It sets out services.'], practical_next_steps: ['Ask your lawyer to review it.'] }, professional_legal_view: { summary: 'hidden professional view' } }, narrative: { status: 'ok', text: 'It is usually signed by everyone.' }, disclaimer: 'Legal information, not legal advice.' }), created_at: '2' },
    { id: 'f', session_id: S3, user_id: OTHER, role: 'user', mode: null, content: 'hearing secret', created_at: '1' },
  ];
  const calls: string[] = [];
  const match = (row: Row, query: URLSearchParams) => {
    for (const [k, v] of query) {
      if (['select', 'order', 'limit'].includes(k)) continue;
      if (k === 'or') { if (!(row.mode === null || row.mode !== SUPERSEDED_MODE)) return false; continue; }
      if (v.startsWith('eq.') && String(row[k]) !== v.slice(3)) return false;
      if (v.startsWith('ilike.') && !String(row[k] ?? '').toLowerCase().includes(v.slice(6).replace(/\*/g, '').toLowerCase())) return false;
      if (v.startsWith('in.(') && !v.slice(4, -1).split(',').includes(String(row[k]))) return false;
    }
    return true;
  };
  const rest: RestCall = async (method, path, body) => {
    calls.push(`${method} ${path}`);
    const [table, qs] = path.split('?');
    const query = new URLSearchParams(qs);
    const data = table === 'chatbot_sessions' ? sessions : messages;
    const hit = data.filter((r) => match(r, query));
    if (method === 'GET') {
      const order = query.get('order') ?? '';
      return [...hit].sort((a, b) => (order.includes('desc') ? -1 : 1) * String(a[order.split('.')[0]] ?? '').localeCompare(String(b[order.split('.')[0]] ?? '')));
    }
    if (method === 'PATCH') { hit.forEach((r) => Object.assign(r, body)); return hit; }
    if (method === 'DELETE') {
      for (const r of hit) { sessions.splice(sessions.indexOf(r), 1); for (let i = messages.length - 1; i >= 0; i--) if (messages[i].session_id === r.id) messages.splice(i, 1); }
      return hit;
    }
    return [];
  };
  return { rest, sessions, messages, calls };
}

const req = (q = '', method = 'GET', body?: unknown) => new Request(`https://x.test/api/v2/navigator-history${q}`, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });

describe('conversation titles', () => {
  it('drops greetings, keeps the first sentence and cuts long text at a word', () => {
    expect(titleFromMessage('hi, so my court date is next week. What should I bring?')).toBe('My court date is next week');
    expect(titleFromMessage('  what   does a status review mean?  ')).toBe('What does a status review mean?');
    const long = titleFromMessage('Can you explain how the society decides whether a child needs protection when there are allegations from a neighbour');
    expect(Array.from(long).length).toBeLessThanOrEqual(60);
    expect(long.endsWith('…')).toBe(true);
    expect(long).not.toMatch(/\s…$/);
    expect(titleFromMessage('hello')).toBe('Hello');
    expect(titleFromMessage('\u0000\u0007')).toBe('New conversation');
  });
});

describe('grouping and search terms', () => {
  it('groups newest first by local day', () => {
    const now = new Date(2026, 11, 8, 15);
    const at = (d: number, h = 9) => new Date(2026, 11, d, h).toISOString();
    const groups = groupSessions([
      { id: 'old', title: null, caseId: null, updatedAt: new Date(2026, 5, 2).toISOString() },
      { id: 'today', title: null, caseId: null, updatedAt: at(8) },
      { id: 'yday', title: null, caseId: null, updatedAt: at(7, 23) },
      { id: 'week', title: null, caseId: null, updatedAt: at(3) },
      { id: 'month', title: null, caseId: null, updatedAt: new Date(2026, 10, 20).toISOString() },
    ], now);
    expect(groups.map((g) => [g.label, g.items.map((i) => i.id)])).toEqual([
      ['Today', ['today']], ['Yesterday', ['yday']], ['Previous 7 days', ['week']], ['Previous 30 days', ['month']],
      [new Date(2026, 5, 2).toLocaleDateString(undefined, { month: 'long', year: 'numeric' }), ['old']],
    ]);
  });

  it('removes PostgREST operators from search text', () => {
    expect(searchTerm('a')).toBeNull();
    expect(searchTerm(' court*),(user_id.neq.x) ')).toBe('court user id.neq.x');
    expect(searchTerm('x'.repeat(500))!.length).toBe(100);
  });
});

describe('restoring saved conversations', () => {
  it('shows visible turns only, keeps sources, and reads earlier legal-chat answers as text', () => {
    const db = fakeDb();
    const nav = toHistoryMessages(db.messages.filter((m) => m.session_id === S1).map((m) => ({ id: m.id, role: m.role, mode: m.mode, content: m.content, createdAt: m.created_at, promptInjectionDetected: false })));
    expect(nav.map((m) => m.text)).toEqual(['When is my hearing about access?', 'Check your notice [S1].']);
    expect(nav[1].sources[0]).toMatchObject({ label: 'S1', citation: 'CYFSA s. 90' });
    const legacy = toHistoryMessages(db.messages.filter((m) => m.session_id === S2).map((m) => ({ id: m.id, role: m.role, mode: m.mode, content: m.content, createdAt: m.created_at, promptInjectionDetected: false })));
    expect(legacy.map((m) => [m.role, m.text, m.legacy])).toEqual([['user', 'What is a plan of care?', false],
      ['assistant', 'A plan of care is a written agreement.\n\nIt is usually signed by everyone.\n\n- It sets out services.\n\nNext steps:\n- Ask your lawyer to review it.', true]]);
  });
});

describe('/api/v2/navigator-history', () => {
  it('is off unless enabled, needs sign-in, and needs the confirmed store', async () => {
    const { rest } = fakeDb();
    expect((await historyRoute({ request: req(), env: {}, deps: { rest, authenticate: verified() } })).status).toBe(404);
    expect((await historyRoute({ request: req(), env: ON, deps: { rest, authenticate: async () => ({ status: 'denied' as const }) } })).status).toBe(401);
    expect((await historyRoute({ request: req(), env: { NAVIGATOR_CHAT_ENABLED: 'true' }, deps: { rest, authenticate: verified() } })).status).toBe(503);
    expect((await historyRoute({ request: req('', 'POST', {}), env: ON, deps: { rest, authenticate: verified() } })).status).toBe(405);
  });

  it('lists only the caller’s conversations, newest first, including earlier legal-chat ones', async () => {
    const { rest } = fakeDb();
    const body = await (await historyRoute({ request: req(), env: ON, deps: { rest, authenticate: verified() } })).json();
    expect(body.sessions.map((s: any) => s.id)).toEqual([S1, S2]);
    expect(body.sessions[0]).toMatchObject({ title: 'Court date questions', caseId: 'case-1' });
  });

  it('searches titles and message text, never another user’s or replaced messages', async () => {
    const { rest, calls } = fakeDb();
    const find = async (q: string) => (await (await historyRoute({ request: req(`?q=${encodeURIComponent(q)}`), env: ON, deps: { rest, authenticate: verified() } })).json()).sessions.map((s: any) => s.id);
    expect(await find('plan of care')).toEqual([S2]);
    expect(await find('HEARING')).toEqual([S1]);
    expect(await find('old draft')).toEqual([]);
    expect(await find('legal')).toEqual([S2]);
    expect(await find('x')).toEqual([]);
    expect(await find('sources')).toEqual([]);
    expect(await find('narrative')).toEqual([]);
    expect(calls.filter((c) => c.startsWith('GET')).every((c) => c.includes(`user_id=eq.${UID}`))).toBe(true);
  });

  it('opens a conversation with its case, and hides other users’ conversations', async () => {
    const { rest } = fakeDb();
    const ok = await (await historyRoute({ request: req(`?session=${S1}`), env: ON, deps: { rest, authenticate: verified() } })).json();
    expect(ok.session).toMatchObject({ id: S1, caseId: 'case-1' });
    expect(ok.messages).toHaveLength(2);
    expect(JSON.stringify(ok)).not.toContain('Old draft');
    expect((await historyRoute({ request: req(`?session=${S3}`), env: ON, deps: { rest, authenticate: verified() } })).status).toBe(404);
    expect((await historyRoute({ request: req('?session=not-a-uuid'), env: ON, deps: { rest, authenticate: verified() } })).status).toBe(404);
  });

  it('reopens an earlier legal-chat answer as text, without the professional view', async () => {
    const { rest } = fakeDb();
    const body = await (await historyRoute({ request: req(`?session=${S2}`), env: ON, deps: { rest, authenticate: verified() } })).json();
    expect(body.messages[1].text).toMatch(/^A plan of care is a written agreement\./);
    expect(JSON.stringify(body)).not.toContain('hidden professional view');
    expect(JSON.stringify(body)).not.toContain('parent_friendly_view');
  });

  it('a very long conversation restores its latest messages', async () => {
    const db = fakeDb();
    for (let i = 0; i < 620; i++) db.messages.push({ id: `x${i}`, session_id: S1, user_id: UID, role: i % 2 ? 'assistant' : 'user', mode: 'navigator', content: i % 2 ? savedAssistantContent({ text: `answer ${i}`, route: {}, sources: [], incomplete: false }) : `question ${i}`, created_at: `z${String(i).padStart(4, '0')}` });
    const body = await (await historyRoute({ request: req(`?session=${S1}`), env: ON, deps: { rest: db.rest, authenticate: verified() } })).json();
    expect(body.truncated).toBe(true);
    expect(body.messages.at(-1).text).toBe('answer 619');
    expect(body.messages.at(-2).text).toBe('question 618');
    expect(body.messages[0].text).toBe('question 120');
  });

  it('renames and deletes only the caller’s conversations', async () => {
    const db = fakeDb();
    const deps = { rest: db.rest, authenticate: verified() };
    expect((await historyRoute({ request: req('', 'PATCH', { session_id: S1, title: 'Hearing prep' }), env: ON, deps })).status).toBe(200);
    expect(db.sessions.find((s) => s.id === S1)!.title).toBe('Hearing prep');
    expect((await historyRoute({ request: req('', 'PATCH', { session_id: S3, title: 'Mine now' }), env: ON, deps })).status).toBe(404);
    expect(db.sessions.find((s) => s.id === S3)!.title).toBe('Someone else');
    expect((await historyRoute({ request: req('', 'PATCH', { session_id: S1, title: '   ' }), env: ON, deps })).status).toBe(400);
    expect((await historyRoute({ request: req(`?session=${S3}`, 'DELETE'), env: ON, deps })).status).toBe(404);
    expect(db.sessions.some((s) => s.id === S3)).toBe(true);
    expect((await historyRoute({ request: req(`?session=${S2}`, 'DELETE'), env: ON, deps })).status).toBe(200);
    expect(db.sessions.some((s) => s.id === S2)).toBe(false);
    expect(db.messages.some((m) => m.session_id === S2)).toBe(false);
  });

  it('fails closed when the database is unreachable', async () => {
    const rest: RestCall = async () => { throw new Error('down'); };
    expect((await historyRoute({ request: req(), env: ON, deps: { rest, authenticate: verified() } })).status).toBe(503);
  });
});

async function run(body: unknown, deps: NavigatorDeps) {
  const prepared = await prepareNavigatorTurn({ uid: UID }, body, deps);
  const c = collector();
  if (prepared.ok === true) await streamNavigatorTurn(prepared.turn, deps, c.emit);
  return c;
}

describe('saving conversations', () => {
  it('titles a new conversation from its first message and moves continued ones to the top', async () => {
    const { store } = memoryStore();
    const touched: string[] = [];
    const titles: string[] = [];
    const createSession = store.createSession.bind(store);
    store.createSession = async (input) => { titles.push(input.title ?? ''); return createSession(input); };
    store.touchSession = async (id: string) => { touched.push(id); };
    const deps = baseDeps({ '*': scriptedModel(['Sure.', 'Again.']) }, { store });
    const first = await run({ message: 'hey, what happens at a first hearing? I am nervous.' }, deps);
    const meta = first.events.find((e) => e.type === 'meta') as { session_id: string };
    const sessionId = meta.session_id;
    await run({ message: 'and after that?', session_id: sessionId }, deps);
    expect(titles).toEqual(['What happens at a first hearing?']);
    expect(touched).toEqual([sessionId, sessionId]);
  });
});
