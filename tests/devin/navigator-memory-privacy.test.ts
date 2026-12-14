/**
 * Navigator memory privacy: owner-only access (reviewers excluded), source and supersession ownership, the
 * navigator_memory_forget_chain contract, distinct error mapping, forget-all with no active notes, and memory purge
 * when a source conversation is deleted. Synthetic data and mocked REST only; no database, network or model calls.
 */
import { describe, expect, it, vi } from 'vitest';
import { onRequest as memoryRoute } from '../../functions/api/v2/navigator-memory';
import { onRequest as historyRoute } from '../../functions/api/v2/navigator-history';
import { handleChatHistory } from '../../functions/api/v2/legal-chat-history';
import { createRest } from '../../functions/api/_parent-cases';
import {
  createInMemoryMemoryStore, MemoryConflictError, MemoryFullError, MemoryInvalidError, MemoryOwnershipError, MemoryUnavailableError,
  type MemoryStore,
} from '../../shared/navigator-ai/memory';
import { editOps } from '../../shared/navigator-ai/memory-reconcile';
import {
  createSupabaseMemoryStore, isCaseOwner, memoryErrorFrom, purgeAccountMemory, purgeCaseMemory, purgeSessionMemory,
} from '../../shared/navigator-ai/supabase-adapters';
import { note, seed } from '../../api/navigatorAi/helpers';

/** Firebase uids are text, not UUIDs. */
const OWNER = 'Xq9kLm2PzR8vT4wY6bN1cD3eF5g2';
const REVIEWER = 'rv7HjK3mN9pQ2sT5uW8xZ1aB4cE6';
const CASE = '22222222-2222-4222-8222-222222222222';
const OTHER_CASE = '99999999-9999-4999-8999-999999999999';
const SESSION = '33333333-3333-4333-8333-333333333333';
const OTHER_SESSION = '44444444-4444-4444-8444-444444444444';
const MESSAGE = '55555555-5555-4555-8555-555555555555';
const NOTE = '66666666-6666-4666-8666-666666666666';
const FOREIGN_NOTE = '77777777-7777-4777-8777-777777777777';

const ON = { NAVIGATOR_CHAT_ENABLED: 'true' };
const STORE_ON = { ...ON, LEGAL_CHAT_STORE_CONFIRMED: 'true', NAVIGATOR_MEMORY_STORE_CONFIRMED: 'true' };
const as = (uid: string) => async () => ({ status: 'verified' as const, uid, email: null, emailVerified: true });
const req = (path: string, init?: RequestInit) => new Request(`https://x.test/api/v2/navigator-memory${path}`, init);
const patch = (body: unknown) => req('', { method: 'PATCH', body: JSON.stringify(body) });
const dbError = (code: string | null, message: string | null) => Object.assign(new Error('CASE_DATABASE_UNAVAILABLE'), { detail: { status: 400, code, message } });

describe('forget chain contract: navigator_memory_forget_chain(p_user_id text, p_note_id uuid) returns integer', () => {
  it('calls the service-role RPC with the Firebase text uid and returns the deleted count', async () => {
    const rest = vi.fn(async () => 3);
    const store = createSupabaseMemoryStore(rest);
    expect(await store.remove(OWNER, NOTE)).toBe(3);
    expect(rest).toHaveBeenCalledWith('POST', 'rpc/navigator_memory_forget_chain', { p_user_id: OWNER, p_note_id: NOTE });
    expect(rest).toHaveBeenCalledTimes(1);
  });

  it('treats 0 as not found, accepts a numeric string, and rejects anything else as unavailable', async () => {
    expect(await createSupabaseMemoryStore(vi.fn(async () => 0)).remove(OWNER, NOTE)).toBe(0);
    expect(await createSupabaseMemoryStore(vi.fn(async () => '2')).remove(OWNER, NOTE)).toBe(2);
    for (const bad of [null, [], [{ id: NOTE }], -1, 1.5, 'two']) {
      await expect(createSupabaseMemoryStore(vi.fn(async () => bad)).remove(OWNER, NOTE)).rejects.toBeInstanceOf(MemoryUnavailableError);
    }
  });

  it('never calls the RPC for a note id that is not a UUID', async () => {
    const rest = vi.fn();
    expect(await createSupabaseMemoryStore(rest).remove(OWNER, 'not-a-uuid')).toBe(0);
    expect(rest).not.toHaveBeenCalled();
  });

  it('a missing RPC (migration not applied yet) is unavailable, not a conflict', async () => {
    const rest = vi.fn(async () => { throw dbError('PGRST202', null); });
    await expect(createSupabaseMemoryStore(rest).remove(OWNER, NOTE)).rejects.toBeInstanceOf(MemoryUnavailableError);
  });
});

describe('distinct RPC error mapping', () => {
  it.each([
    [dbError('40001', 'MEMORY_CONFLICT'), MemoryConflictError],
    [dbError('40P01', null), MemoryConflictError],
    [dbError('54000', 'MEMORY_FULL'), MemoryFullError],
    [dbError('22023', 'MEMORY_INVALID'), MemoryInvalidError],
    [dbError('22P02', null), MemoryInvalidError],
    [dbError('42501', 'MEMORY_NOT_OWNED'), MemoryOwnershipError],
    [dbError('23503', null), MemoryOwnershipError],
    [dbError('PGRST202', null), MemoryUnavailableError],
    [dbError(null, null), MemoryUnavailableError],
    [new TypeError('fetch failed'), MemoryUnavailableError],
  ])('%#', (error, kind) => expect(memoryErrorFrom(error)).toBeInstanceOf(kind));

  it('apply maps each database error to its own kind instead of a conflict', async () => {
    for (const [error, kind] of [[dbError('40001', 'MEMORY_CONFLICT'), MemoryConflictError], [dbError('54000', 'MEMORY_FULL'), MemoryFullError], [dbError('08006', null), MemoryUnavailableError]] as const) {
      const store = createSupabaseMemoryStore(vi.fn(async () => { throw error; }));
      await expect(store.apply(OWNER, null, [{ op: 'patch', id: NOTE, version: 1, set: { confidence: 1 } }])).rejects.toBeInstanceOf(kind);
    }
    await expect(createSupabaseMemoryStore(vi.fn()).apply(OWNER, null, [{ op: 'retract', id: 'bad', version: 1 }])).rejects.toBeInstanceOf(MemoryInvalidError);
  });

  it('the REST client keeps the SQLSTATE and raised token from a PostgREST error, never free-text database messages', async () => {
    const env = { STAGING_SUPABASE_URL: 'https://db.test', STAGING_SUPABASE_SERVICE_ROLE_KEY: 'synthetic' };
    const reply = (body: unknown, status: number) => vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
    const conflict = await createRest(env as never, reply({ code: '40001', message: 'MEMORY_CONFLICT', details: null }, 409))('POST', 'rpc/x', {}).catch((e) => e);
    expect(conflict.detail).toEqual({ status: 409, code: '40001', message: 'MEMORY_CONFLICT' });
    expect(memoryErrorFrom(conflict)).toBeInstanceOf(MemoryConflictError);
    const leak = await createRest(env as never, reply({ code: '23505', message: 'Key (content)=(My son Sam) already exists' }, 409))('POST', 'rpc/x', {}).catch((e) => e);
    expect(leak.detail).toEqual({ status: 409, code: '23505', message: null });
    const html = await createRest(env as never, vi.fn(async () => new Response('<html>bad gateway</html>', { status: 502 })) as never)('GET', 'x').catch((e) => e);
    expect(html.detail).toEqual({ status: 502, code: null, message: null });
    expect(html.status).toBe(503);
  });
});

/** A tiny PostgREST stand-in for reference checks: rows by table, filtered by user_id and id=in.(...). */
function fakeDb(tables: Record<string, Array<Record<string, unknown>>>) {
  const calls: Array<[string, string, unknown]> = [];
  const rest = vi.fn(async (method: string, path: string, body?: unknown) => {
    calls.push([method, path, body]);
    if (path === 'rpc/navigator_memory_apply') return [];
    const [table, query] = path.split('?');
    const params = new URLSearchParams(query);
    const user = params.get('user_id')?.replace(/^eq\./, '');
    const ids = params.get('id')?.match(/^in\.\((.*)\)$/)?.[1].split(',');
    const caseFilter = params.get('case_id');
    return (tables[table] ?? []).filter((r) => (!user || r.user_id === user) && (!ids || ids.includes(String(r.id)))
      && (!caseFilter || (caseFilter === 'is.null' ? r.case_id === null : r.case_id === caseFilter.replace(/^eq\./, ''))));
  });
  return { rest, calls, rpcCalled: () => calls.some(([, p]) => p === 'rpc/navigator_memory_apply') };
}

describe('source and supersession ownership before a write', () => {
  const tables = () => ({
    chatbot_sessions: [{ id: SESSION, user_id: OWNER }, { id: OTHER_SESSION, user_id: REVIEWER }],
    chatbot_messages: [{ id: MESSAGE, user_id: OWNER, session_id: SESSION }],
    navigator_memory: [{ id: NOTE, user_id: OWNER, case_id: CASE }, { id: FOREIGN_NOTE, user_id: REVIEWER, case_id: CASE }],
  });

  it('writes when every cited conversation, message and linked version is the owner’s, in this case', async () => {
    const db = fakeDb(tables());
    const record = note({ content: 'Lawyer: Dana Smith', sourceSessionId: SESSION, sourceMessageId: MESSAGE, supersedes: NOTE });
    await createSupabaseMemoryStore(db.rest).apply(OWNER, CASE, [{ op: 'insert', record }, { op: 'supersede', id: NOTE, version: 1, by: record.id }]);
    expect(db.rpcCalled()).toBe(true);
    for (const [method, path] of db.calls) if (method === 'GET') expect(path).toContain(`user_id=eq.${OWNER}`);
  });

  it.each([
    ['a conversation of another user', { sourceSessionId: OTHER_SESSION }],
    ['a message from a different conversation', { sourceSessionId: OTHER_SESSION, sourceMessageId: MESSAGE }],
    ['a message that does not exist for this owner', { sourceMessageId: '88888888-8888-4888-8888-888888888888' }],
    ['another user’s version', { supersedes: FOREIGN_NOTE }],
  ])('refuses a record citing %s, before the RPC', async (_label, over) => {
    const db = fakeDb(tables());
    await expect(createSupabaseMemoryStore(db.rest).apply(OWNER, CASE, [{ op: 'insert', record: note({ content: 'A synthetic note', ...over }) }]))
      .rejects.toBeInstanceOf(MemoryOwnershipError);
    expect(db.rpcCalled()).toBe(false);
  });

  it('refuses a supersession by another user’s version or a version in another case', async () => {
    const db = fakeDb(tables());
    await expect(createSupabaseMemoryStore(db.rest).apply(OWNER, CASE, [{ op: 'supersede', id: NOTE, version: 1, by: FOREIGN_NOTE }])).rejects.toBeInstanceOf(MemoryOwnershipError);
    await expect(createSupabaseMemoryStore(db.rest).apply(OWNER, OTHER_CASE, [{ op: 'insert', record: note({ content: 'Moved note', supersedes: NOTE }) }])).rejects.toBeInstanceOf(MemoryOwnershipError);
    expect(db.rpcCalled()).toBe(false);
  });

  it('the in-memory store enforces the same supersession scope', async () => {
    const s = createInMemoryMemoryStore();
    const [theirs] = await seed(s, REVIEWER, CASE, { content: 'reviewer note' });
    const [mine] = await seed(s, OWNER, OTHER_CASE, { content: 'other case note' });
    await expect(seed(s, OWNER, CASE, { content: 'steals a chain', supersedes: theirs.id })).rejects.toBeInstanceOf(MemoryOwnershipError);
    await expect(seed(s, OWNER, CASE, { content: 'crosses cases', supersedes: mine.id })).rejects.toBeInstanceOf(MemoryOwnershipError);
    await expect(s.apply(OWNER, OTHER_CASE, [{ op: 'supersede', id: mine.id, version: 1, by: theirs.id }])).rejects.toBeInstanceOf(MemoryOwnershipError);
    expect(s.all()).toHaveLength(2);
  });
});

describe('non-UUID owner ids, concurrency and isolation (in-memory store, same semantics as the SQL functions)', () => {
  it('a correction chain of a Firebase text uid is forgotten whole, and only for that owner', async () => {
    const s = createInMemoryMemoryStore();
    const [first] = await seed(s, OWNER, CASE, { content: 'Lawyer: Dana Smith', sourceQuote: 'my lawyer is Dana Smith' });
    const one = editOps(await s.list(OWNER, CASE, { includeHistory: true }), first.id, { content: 'Lawyer: Dana Smyth' })!;
    await s.apply(OWNER, CASE, one.ops);
    const two = editOps(await s.list(OWNER, CASE, { includeHistory: true }), one.record.id, { content: 'Lawyer: Dana Smythe' })!;
    await s.apply(OWNER, CASE, two.ops);
    await seed(s, OWNER, CASE, { content: 'Worker: Pat Lee' });
    await seed(s, REVIEWER, CASE, { content: 'Lawyer: Dana Smith' });
    expect(await s.remove(REVIEWER, first.id)).toBe(0);
    expect(await s.remove(OWNER, first.id)).toBe(3);
    expect((await s.list(OWNER, CASE, { includeHistory: true })).map((i) => i.content)).toEqual(['Worker: Pat Lee']);
    expect(s.all().some((i) => i.sourceQuote === 'my lawyer is Dana Smith')).toBe(false);
    expect(await s.list(REVIEWER, CASE)).toHaveLength(1);
  });

  it('a forget racing an edit leaves nothing of the chain, whichever lands first', async () => {
    for (let round = 0; round < 10; round++) {
      const s = createInMemoryMemoryStore();
      const [n] = await seed(s, OWNER, CASE, { content: 'Next meeting: May 3' });
      const edit = editOps(await s.list(OWNER, CASE, { includeHistory: true }), n.id, { content: 'Next meeting: May 4' })!;
      const work = [s.apply(OWNER, CASE, edit.ops), s.remove(OWNER, n.id)];
      if (round % 2) work.reverse();
      const results = await Promise.allSettled(work);
      for (const r of results) if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(MemoryConflictError);
      // Whichever order: either the edit failed on a deleted note, or the new version joined the chain and was deleted.
      const left = await s.list(OWNER, CASE, { includeHistory: true });
      expect(left.filter((i) => i.content === 'Next meeting: May 3')).toEqual([]);
      if (left.length) expect(await s.remove(OWNER, left[0].id)).toBe(1);
    }
  });

  it('concurrent edits of one note: one wins, the rest get a conflict, and no version is lost', async () => {
    const s = createInMemoryMemoryStore();
    const [n] = await seed(s, OWNER, CASE, { content: 'Next court date: June 2' });
    const all = await s.list(OWNER, CASE, { includeHistory: true });
    const results = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => s.apply(OWNER, CASE, editOps(all, n.id, { content: `Next court date: June ${10 + i}` })!.ops)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected' && r.reason instanceof MemoryConflictError)).toHaveLength(7);
    expect(await s.list(OWNER, CASE, { includeHistory: true })).toHaveLength(2);
  });

  it('forget-all is scoped to owner and case and removes every version, active or not', async () => {
    const s = createInMemoryMemoryStore();
    const [a] = await seed(s, OWNER, CASE, { content: 'Retracted note' });
    await s.apply(OWNER, CASE, [{ op: 'retract', id: a.id, version: 1 }]);
    await seed(s, OWNER, OTHER_CASE, { content: 'Other case' });
    await seed(s, OWNER, null, { content: 'General note' });
    await seed(s, REVIEWER, CASE, { content: 'Reviewer note' });
    expect(await s.list(OWNER, CASE)).toEqual([]);
    expect(await s.removeAll(OWNER, CASE)).toBe(1);
    expect(s.all().map((i) => i.content).sort()).toEqual(['General note', 'Other case', 'Reviewer note']);
  });
});

describe('/api/v2/navigator-memory ownership and errors', () => {
  const owns = async (uid: string, caseId: string) => uid === OWNER && caseId === CASE;
  const call = (uid: string, request: Request, store: MemoryStore, over: Record<string, unknown> = {}) =>
    memoryRoute({ request, env: ON, deps: { authenticate: as(uid), store, ownsCase: owns, ...over } });

  it('an invited reviewer cannot read or change the owner’s case memory', async () => {
    const s = createInMemoryMemoryStore();
    const [n] = await seed(s, OWNER, CASE, { content: 'Owner note' });
    const list = vi.spyOn(s, 'list');
    const res = await call(REVIEWER, req(`?case_id=${CASE}&history=true`), s);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'CASE_NOT_FOUND', message: 'That case was not found in your account.' });
    expect((await call(REVIEWER, patch({ id: n.id, case_id: CASE, content: 'Reviewer edit' }), s)).status).toBe(404);
    expect((await call(REVIEWER, patch({ id: n.id, case_id: CASE, action: 'confirm' }), s)).status).toBe(404);
    expect(list).not.toHaveBeenCalled();
    expect((await call(REVIEWER, req(`?id=${n.id}`, { method: 'DELETE' }), s)).status).toBe(404);
    expect(await (await call(REVIEWER, req(`?all=true&case_id=${CASE}`, { method: 'DELETE' }), s)).json()).toEqual({ deleted: 0 });
    expect(await s.list(OWNER, CASE)).toHaveLength(1);
    const own = await (await call(OWNER, req(`?case_id=${CASE}`), s)).json();
    expect(own.items.map((i: { content: string }) => i.content)).toEqual(['Owner note']);
  });

  it('fails closed when case ownership cannot be checked', async () => {
    const s = createInMemoryMemoryStore();
    expect((await memoryRoute({ request: req(`?case_id=${CASE}`), env: ON, deps: { authenticate: as(OWNER), store: s } })).status).toBe(503);
    expect((await call(OWNER, req(`?case_id=${CASE}`), s, { ownsCase: async () => { throw new Error('down'); } })).status).toBe(503);
  });

  it('checks ownership through the matters table with the verified uid and an active account', async () => {
    const rest = vi.fn(async (_method: string, _path: string): Promise<unknown> => []);
    expect(await isCaseOwner(rest, REVIEWER, CASE)).toBe(false);
    expect(rest.mock.calls[0][1]).toBe(`navigator_matters?select=id,accounts!inner(firebase_uid)&id=eq.${CASE}&accounts.firebase_uid=eq.${REVIEWER}&accounts.status=eq.active&limit=2`);
    expect(await isCaseOwner(vi.fn(async () => [{ id: CASE }]), OWNER, CASE)).toBe(true);
    expect(await isCaseOwner(rest, OWNER, 'not-a-uuid')).toBe(false);
  });

  it('forget-all works with zero active notes and deletes the remaining history and quotes', async () => {
    const s = createInMemoryMemoryStore();
    const [a] = await seed(s, OWNER, CASE, { content: 'Retracted note', sourceQuote: 'retracted words' });
    await s.apply(OWNER, CASE, [{ op: 'retract', id: a.id, version: 1 }]);
    expect((await (await call(OWNER, req(`?case_id=${CASE}`), s)).json()).items).toEqual([]);
    const res = await call(OWNER, req(`?all=true&case_id=${CASE}`, { method: 'DELETE' }), s);
    expect(await res.json()).toEqual({ deleted: 1 });
    expect(s.all()).toEqual([]);
    expect(await (await call(OWNER, req(`?all=true&case_id=${CASE}`, { method: 'DELETE' }), s)).json()).toEqual({ deleted: 0 });
  });

  it('forget-one reports how many versions were deleted', async () => {
    const s = createInMemoryMemoryStore();
    const [n] = await seed(s, OWNER, null, { content: 'First version' });
    await s.apply(OWNER, null, editOps(await s.list(OWNER, null, { includeHistory: true }), n.id, { content: 'Second version' })!.ops);
    expect(await (await call(OWNER, req(`?id=${n.id}`, { method: 'DELETE' }), s)).json()).toEqual({ deleted: 2 });
  });

  it.each([
    [new MemoryConflictError(), 409, 'MEMORY_CONFLICT'],
    [new MemoryFullError(), 422, 'MEMORY_FULL'],
    [new MemoryInvalidError(), 400, 'MEMORY_INVALID'],
    [new MemoryOwnershipError(), 404, 'NOT_FOUND'],
    [new MemoryUnavailableError(), 503, 'MEMORY_UNAVAILABLE'],
    [new Error('anything else'), 503, 'MEMORY_UNAVAILABLE'],
  ])('maps %s to %i', async (error, status, code) => {
    const s = createInMemoryMemoryStore();
    const [n] = await seed(s, OWNER, null, { content: 'A note' });
    const failing: MemoryStore = { ...s, apply: async () => { throw error; }, remove: async () => { throw error; } };
    const edited = await call(OWNER, patch({ id: n.id, content: 'A changed note' }), failing);
    expect([edited.status, (await edited.json()).error]).toEqual([status, code]);
    const removed = await call(OWNER, req(`?id=${n.id}`, { method: 'DELETE' }), failing);
    expect([removed.status, (await removed.json()).error]).toEqual([status, code]);
  });

  it('stays off with the memory flags off', async () => {
    expect((await memoryRoute({ request: req(''), env: {}, deps: { authenticate: as(OWNER) } })).status).toBe(404);
    const res = await memoryRoute({ request: req(''), env: ON, deps: { authenticate: as(OWNER) } });
    expect([res.status, (await res.json()).error]).toEqual([503, 'MEMORY_NOT_CONFIGURED']);
  });
});

describe('purge on source, case and account deletion', () => {
  it('scopes every purge to the owner, with the text uid encoded and not cast', async () => {
    const rest = vi.fn(async (_method: string, _path: string, _body?: unknown, _prefer?: string): Promise<unknown> => [{ id: NOTE }, { id: FOREIGN_NOTE }]);
    expect(await purgeSessionMemory(rest, OWNER, SESSION)).toBe(2);
    expect(await purgeCaseMemory(rest, OWNER, CASE)).toBe(2);
    expect(await purgeAccountMemory(rest, 'uid with/odd&chars')).toBe(2);
    expect(rest.mock.calls.map((c) => [c[0], c[1], c[3]])).toEqual([
      ['DELETE', `navigator_memory?user_id=eq.${OWNER}&source_session_id=eq.${SESSION}&select=id`, 'return=representation'],
      ['DELETE', `navigator_memory?user_id=eq.${OWNER}&case_id=eq.${CASE}&select=id`, 'return=representation'],
      ['DELETE', 'navigator_memory?user_id=eq.uid%20with%2Fodd%26chars&select=id', 'return=representation'],
    ]);
    expect(await purgeSessionMemory(rest, OWNER, 'bad')).toBe(0);
    expect(await purgeCaseMemory(rest, '', CASE)).toBe(0);
    expect(await purgeAccountMemory(rest, '')).toBe(0);
    expect(rest).toHaveBeenCalledTimes(3);
  });

  const sessionRest = (failMemory = false) => {
    const calls: string[] = [];
    const rest = vi.fn(async (method: string, path: string) => {
      calls.push(`${method} ${path.split('?')[0]}`);
      if (path.startsWith('navigator_memory') && failMemory) throw new Error('down');
      return path.startsWith('chatbot_sessions') ? [{ id: SESSION }] : [{ id: NOTE }];
    });
    return { rest, calls };
  };

  it('navigator-history: deleting a conversation purges its memory first, only when memory is on', async () => {
    const del = new Request(`https://x.test/api/v2/navigator-history?session=${SESSION}`, { method: 'DELETE' });
    const on = sessionRest();
    expect((await historyRoute({ request: del.clone(), env: STORE_ON, deps: { authenticate: as(OWNER), rest: on.rest } } as never)).status).toBe(200);
    expect(on.calls).toEqual(['DELETE navigator_memory', 'DELETE chatbot_sessions']);
    expect(on.rest.mock.calls[0][1]).toContain(`user_id=eq.${OWNER}&source_session_id=eq.${SESSION}`);
    const off = sessionRest();
    await historyRoute({ request: del.clone(), env: { ...STORE_ON, NAVIGATOR_MEMORY_STORE_CONFIRMED: undefined }, deps: { authenticate: as(OWNER), rest: off.rest } } as never);
    expect(off.calls).toEqual(['DELETE chatbot_sessions']);
    const failing = sessionRest(true);
    expect((await historyRoute({ request: del.clone(), env: STORE_ON, deps: { authenticate: as(OWNER), rest: failing.rest } } as never)).status).toBe(503);
    expect(failing.calls).toEqual(['DELETE navigator_memory']);
  });

  it('legal-chat-history: the shared conversation tables purge Navigator memory too', async () => {
    const env = { LEGAL_CHAT_ENABLED: 'true', LEGAL_CHAT_STORE_CONFIRMED: 'true', NAVIGATOR_MEMORY_STORE_CONFIRMED: 'true' };
    const del = () => new Request(`https://x.test/api/v2/legal-chat-history?session=${SESSION}`, { method: 'DELETE' });
    const on = sessionRest();
    expect((await handleChatHistory(del(), env as never, { authenticate: as(OWNER) as never, rest: on.rest })).status).toBe(200);
    expect(on.calls).toEqual(['DELETE navigator_memory', 'DELETE chatbot_sessions']);
    const off = sessionRest();
    await handleChatHistory(del(), { ...env, NAVIGATOR_MEMORY_STORE_CONFIRMED: 'false' } as never, { authenticate: as(OWNER) as never, rest: off.rest });
    expect(off.calls).toEqual(['DELETE chatbot_sessions']);
    const failing = sessionRest(true);
    expect((await handleChatHistory(del(), env as never, { authenticate: as(OWNER) as never, rest: failing.rest })).status).toBe(503);
    expect(failing.calls).toEqual(['DELETE navigator_memory']);
  });
});
