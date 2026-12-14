import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { onRequest as chat, sseResponse as toSse } from '../../functions/api/v2/navigator-chat';
import { onRequest as memoryRoute } from '../../functions/api/v2/navigator-memory';
import { onRequest as speechRoute } from '../../functions/api/v2/navigator-speech';
import { availableProviders } from '../../functions/api/v2/_navigator-env';
import { resetRateLimitsForTests } from '../../functions/api/_rate-limit';
import { authorizeNavigatorCall } from '../../shared/navigator-ai/budget';
import { createInMemoryMemoryStore } from '../../shared/navigator-ai/memory';
import { createNavigatorStore, createSupabaseMemoryStore } from '../../shared/navigator-ai/supabase-adapters';
import { sseEvents } from '../../shared/navigator-ai/providers';
import { baseDeps, note, scriptedModel, seed, UID } from './helpers';

const verified = async () => ({ status: 'verified' as const, uid: UID, email: null, emailVerified: true });
const denied = async () => ({ status: 'denied' as const });
const ON = { NAVIGATOR_CHAT_ENABLED: 'true' };
const post = (body: unknown, path = 'navigator-chat') => new Request(`https://x.test/api/v2/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

async function readEvents(res: Response) {
  const out: Array<Record<string, any>> = [];
  for await (const e of sseEvents(res.body!)) out.push(JSON.parse(e.data));
  return out;
}

beforeEach(() => resetRateLimitsForTests());
afterEach(() => vi.restoreAllMocks());

describe('/api/v2/navigator-chat', () => {
  it('does not load case context or a model without explicit case consent', async () => {
    const build = vi.fn();
    const response = await chat({ request: post({ message: 'Compare my case papers', case_id: '44444444-4444-4444-8444-444444444444' }),
      env: ON, deps: { authenticate: async () => ({ status: 'verified' as const, uid: UID }), build } } as never);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'CASE_CONSENT_REQUIRED' });
    expect(build).not.toHaveBeenCalled();
  });

  it('is 404 unless the flag is exactly "true"', async () => {
    for (const env of [{}, { NAVIGATOR_CHAT_ENABLED: 'TRUE' }, { NAVIGATOR_CHAT_ENABLED: '1' }]) {
      expect((await chat({ request: post({ message: 'hi' }), env, deps: { authenticate: verified } })).status).toBe(404);
    }
  });

  it('requires a verified sign-in', async () => {
    expect((await chat({ request: post({ message: 'hi' }), env: ON, deps: { authenticate: denied } })).status).toBe(401);
    expect((await chat({ request: post({ message: 'hi' }), env: ON, deps: { authenticate: async () => ({ status: 'unavailable' as const }) } })).status).toBe(503);
  });

  it('rejects other methods and bad JSON', async () => {
    expect((await chat({ request: new Request('https://x.test/api/v2/navigator-chat'), env: ON })).status).toBe(405);
    const bad = new Request('https://x.test/api/v2/navigator-chat', { method: 'POST', body: '{' });
    expect((await chat({ request: bad, env: ON, deps: { authenticate: verified } })).status).toBe(400);
  });

  it('streams server-sent events for a turn', async () => {
    const deps = baseDeps({ '*': scriptedModel(['Hello from Navigator.']) });
    const res = await chat({ request: post({ message: 'hi there' }), env: ON, deps: { authenticate: verified, build: async () => deps } });
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(res.headers.get('cache-control')).toBe('no-store');
    const events = await readEvents(res);
    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(['meta', 'delta', 'done']));
    expect(events.filter((e) => e.type === 'delta').map((e) => e.text).join('')).toBe('Hello from Navigator.');
  });

  it('returns JSON errors before streaming when the turn cannot start', async () => {
    const deps = baseDeps({}, { availableProviders: new Set() });
    const res = await chat({ request: post({ message: 'hi' }), env: ON, deps: { authenticate: verified, build: async () => deps } });
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe('NO_MODEL_CONFIGURED');
  });

  it('rate-limits a burst from one account', async () => {
    const deps = baseDeps({ '*': scriptedModel(['ok']) });
    let last = 0;
    for (let i = 0; i < 21; i++) last = (await chat({ request: post({ message: 'hi' }), env: ON, deps: { authenticate: verified, build: async () => deps } })).status;
    expect(last).toBe(429);
  });

  it('an unexpected failure ends the stream with a generic error', async () => {
    const res = toSse(async () => { throw new Error('secret internal detail'); });
    const events = await readEvents(res);
    expect(events).toEqual([{ type: 'error', code: 'INTERNAL_ERROR', message: 'Something went wrong. Please try again.', retryable: true }]);
  });
});

describe('provider approval', () => {
  it('needs both owner approval and a key; defaults to Anthropic only', () => {
    expect([...availableProviders({ ANTHROPIC_API_KEY: 'a', OPENAI_API_KEY: 'o', GEMINI_API_KEY: 'g' })]).toEqual(['anthropic']);
    expect([...availableProviders({ NAVIGATOR_PROVIDERS: 'anthropic, gemini', ANTHROPIC_API_KEY: 'a', GEMINI_API_KEY: 'g' })]).toEqual(['anthropic', 'gemini']);
    expect([...availableProviders({ NAVIGATOR_PROVIDERS: 'openai' })]).toEqual([]);
  });
});

describe('navigator budget', () => {
  const ok = async () => 'ok' as const;
  it('stops on any emergency stop before touching a counter', async () => {
    for (const env of [{ NAVIGATOR_EMERGENCY_STOP: 'true' }, { LEGAL_CHAT_EMERGENCY_STOP: 'true' }, { AI_EMERGENCY_STOP: 'true' }]) {
      const counter = vi.fn(ok);
      expect(await authorizeNavigatorCall({ env, uid: UID, counter })).toEqual({ allowed: false, reason: 'emergency_stop' });
      expect(counter).not.toHaveBeenCalled();
    }
  });
  it('enforces user and global caps and fails closed', async () => {
    expect(await authorizeNavigatorCall({ env: {}, uid: UID, counter: async (k) => (k.startsWith('nvu:') ? 'limit' : 'ok') })).toEqual({ allowed: false, reason: 'user_limit' });
    expect(await authorizeNavigatorCall({ env: {}, uid: UID, counter: async (k) => (k.startsWith('nvg:') ? 'limit' : 'ok') })).toEqual({ allowed: false, reason: 'global_limit' });
    expect(await authorizeNavigatorCall({ env: {}, uid: UID, counter: async () => { throw new Error('x'); } })).toEqual({ allowed: false, reason: 'counter_unavailable' });
    expect(await authorizeNavigatorCall({ env: { NAVIGATOR_USER_DAILY_CALLS: '0' }, uid: UID, counter: ok })).toEqual({ allowed: false, reason: 'user_limit' });
    expect((await authorizeNavigatorCall({ env: {}, uid: UID, counter: ok })).allowed).toBe(true);
  });
});

describe('/api/v2/navigator-memory', () => {
  const ID = '55555555-5555-4555-8555-555555555555';
  it('is 404 when off and 503 until both store flags are on', async () => {
    expect((await memoryRoute({ request: new Request('https://x.test/api/v2/navigator-memory'), env: {} })).status).toBe(404);
    expect((await memoryRoute({ request: new Request('https://x.test/api/v2/navigator-memory'), env: { ...ON, LEGAL_CHAT_STORE_CONFIRMED: 'true' }, deps: { authenticate: verified } })).status).toBe(503);
    expect((await memoryRoute({ request: new Request('https://x.test/api/v2/navigator-memory'), env: ON, deps: { authenticate: denied } })).status).toBe(401);
  });

  it('lists, corrects, confirms and deletes only the caller’s notes', async () => {
    const store = createInMemoryMemoryStore();
    const [mine] = await seed(store, UID, null, { content: 'my note' });
    const [theirs] = await seed(store, 'other', null, { content: 'their note' });
    const call = (req: Request) => memoryRoute({ request: req, env: ON, deps: { authenticate: verified, store } });
    const list = await (await call(new Request('https://x.test/api/v2/navigator-memory'))).json();
    expect(list.items.map((i: { content: string }) => i.content)).toEqual(['my note']);
    expect(list.items[0].userId).toBeUndefined();
    const patch = (body: Record<string, unknown>) => new Request('https://x.test/api/v2/navigator-memory', { method: 'PATCH', body: JSON.stringify(body) });
    expect((await call(patch({ id: theirs.id, content: 'hijack' }))).status).toBe(404);
    expect((await call(patch({ id: theirs.id, action: 'confirm' }))).status).toBe(404);
    expect((await call(patch({ id: mine.id, content: 'x' }))).status).toBe(400);
    expect((await call(patch({ id: mine.id, category: 'not-a-category' }))).status).toBe(400);
    expect((await call(patch({ id: ID, content: 'valid text' }))).status).toBe(404);
    const corrected = (await (await call(patch({ id: mine.id, content: 'corrected note' }))).json()).item;
    expect(corrected).toMatchObject({ content: 'corrected note', source: 'user_edited', verification: 'user_confirmed', supersedes: mine.id });
    // The earlier version is kept as history and can be listed.
    const history = await (await call(new Request('https://x.test/api/v2/navigator-memory?history=true'))).json();
    expect(history.items.map((i: { status: string }) => i.status).sort()).toEqual(['active', 'superseded']);
    // Editing the superseded version is refused: it is no longer the current note.
    expect((await call(patch({ id: mine.id, content: 'stale edit' }))).status).toBe(404);
    expect((await (await call(patch({ id: corrected.id, action: 'confirm' }))).json()).item).toMatchObject({ confidence: 1 });
    expect((await call(new Request(`https://x.test/api/v2/navigator-memory?id=${theirs.id}`, { method: 'DELETE' }))).status).toBe(404);
    expect((await call(new Request(`https://x.test/api/v2/navigator-memory?id=${corrected.id}`, { method: 'DELETE' }))).status).toBe(200);
    // Deleting a note deletes its earlier versions too.
    expect(await store.list(UID, null, { includeHistory: true })).toHaveLength(0);
    expect((await call(new Request('https://x.test/api/v2/navigator-memory?all=true', { method: 'DELETE' }))).status).toBe(200);
    expect(await store.list('other', null)).toHaveLength(1);
    expect((await call(new Request('https://x.test/api/v2/navigator-memory?case_id=bad'))).status).toBe(400);
  });

  it('answers 409 when the note changed in another window', async () => {
    const store = createInMemoryMemoryStore();
    const [mine] = await seed(store, UID, null, { content: 'my note' });
    const racing: typeof store = { ...store, async apply(u, c, ops) { await store.apply(u, c, [{ op: 'patch', id: mine.id, version: 1, set: { confidence: 0.5 } }]); return store.apply(u, c, ops); } };
    const res = await memoryRoute({ request: new Request('https://x.test/api/v2/navigator-memory', { method: 'PATCH', body: JSON.stringify({ id: mine.id, content: 'my corrected note' }) }), env: ON, deps: { authenticate: verified, store: racing } });
    expect(res.status).toBe(409);
    expect((await store.list(UID, null)).map((i) => i.content)).toEqual(['my note']);
  });
});

describe('supabase adapters', () => {
  const SID = '66666666-6666-4666-8666-666666666666';
  const MID = '77777777-7777-4777-8777-777777777777';
  it('scopes every conversation and memory query to the user', async () => {
    const calls: Array<[string, string, unknown]> = [];
    const row = { id: MID, user_id: UID, case_id: null, category: 'fact', content: 'note', assertion: 'stated', confidence: 0.9, verification: 'user_reported', status: 'active', source: 'user_stated', version: 1, created_at: 't', updated_at: 't' };
    const rest = vi.fn(async (method: string, path: string, body?: unknown) => { calls.push([method, path, body]); if (path === 'rpc/navigator_memory_forget_chain') return 1; return method === 'POST' || path.includes('id=eq.') ? [row] : []; });
    const store = createNavigatorStore(rest as never);
    await store.listTurns(SID, UID);
    await store.markSuperseded(SID, UID, [MID, 'not-a-uuid']);
    expect(await store.appendTurn!({ sessionId: SID, userId: UID, role: 'user', mode: 'navigator:user', content: 'hi', promptInjectionDetected: false })).toBe(MID);
    const memory = createSupabaseMemoryStore(rest as never);
    await memory.list(UID, null);
    await memory.apply(UID, null, [{ op: 'insert', record: note({ id: MID, content: 'note', sourceSessionId: 'x' }) }, { op: 'patch', id: MID, version: 1, set: { confidence: 1 } }]);
    await memory.remove(UID, MID);
    await memory.removeAll(UID, null);
    for (const [method, path] of calls) if (method !== 'POST') expect(path).toMatch(/user_id=eq\.user-a/);
    expect(calls.find(([, path]) => path === 'rpc/navigator_memory_forget_chain')?.[2]).toEqual({ p_user_id: UID, p_note_id: MID });
    expect(calls.find(([m]) => m === 'PATCH' && String(calls[1][1]).includes('chatbot_messages'))?.[1]).toContain(`id=in.(${MID})`);
    const rpc = calls.find(([, path]) => path === 'rpc/navigator_memory_apply')![2] as { p_user_id: string; p_ops: Array<{ record?: Record<string, unknown> }> };
    expect(rpc.p_user_id).toBe(UID);
    expect(rpc.p_ops[0].record).toMatchObject({ id: MID, source_session_id: null });
    expect(rpc.p_ops[0].record).not.toHaveProperty('user_id');
    await expect(memory.apply(UID, null, [{ op: 'retract', id: 'not-a-uuid', version: 1 }])).rejects.toThrow('INVALID_MEMORY_ID');
    expect(await store.listTurns('bad', UID)).toEqual([]);
    expect(await memory.remove(UID, 'bad')).toBe(0);
  });
});

describe('/api/v2/navigator-speech', () => {
  const env = { ...ON, NAVIGATOR_TTS_PROVIDER: 'openai', NAVIGATOR_PROVIDERS: 'anthropic,openai', OPENAI_API_KEY: 'sk-test' };
  it('is 404 unless server speech is configured and approved', async () => {
    expect((await speechRoute({ request: post({ text: 'hi' }, 'navigator-speech'), env: ON })).status).toBe(404);
    expect((await speechRoute({ request: post({ text: 'hi' }, 'navigator-speech'), env: { ...env, NAVIGATOR_PROVIDERS: 'anthropic' } })).status).toBe(404);
  });

  it('checks the budget before calling the provider and returns audio', async () => {
    const fetcher = vi.fn(async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 }));
    const refused = await speechRoute({ request: post({ text: 'Hello' }, 'navigator-speech'), env, deps: { authenticate: verified, fetcher: fetcher as never, authorize: async () => ({ allowed: false, reason: 'global_limit' }) } });
    expect(refused.status).toBe(429);
    expect(fetcher).not.toHaveBeenCalled();
    const res = await speechRoute({ request: post({ text: '**CYFSA** s. 74 [S1]' }, 'navigator-speech'), env, deps: { authenticate: verified, fetcher: fetcher as never, authorize: async () => ({ allowed: true }) } });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('audio/mpeg');
    const body = JSON.parse((fetcher.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(body.input).toBe('C Y F S A section 74');
    expect((await speechRoute({ request: post({ text: 'x'.repeat(1501) }, 'navigator-speech'), env, deps: { authenticate: verified, fetcher: fetcher as never } })).status).toBe(400);
  });
});
