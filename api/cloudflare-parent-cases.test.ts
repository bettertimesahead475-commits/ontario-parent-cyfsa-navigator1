import { describe, expect, it, vi } from 'vitest';
import { createRest, handleCreateCase, handleListCases, handleRenameCase } from '../functions/api/_parent-cases';
import { NATIVE_API_ROUTES } from '../functions/api/_native-api-routes';
import { onRequestPost as createRoute } from '../functions/api/workspace/cases';
import { onRequestPatch as renameRoute } from '../functions/api/workspace/cases/[matterId]';
import { onRequestGet as listRoute } from '../functions/api/review-matters';

// Offline double of the staging PostgREST surface used by the native case routes. It is NOT a
// database test: it proves the request shapes, filters and ownership rules, not live RLS or SQL.
const env = { FIREBASE_PROJECT_ID: 'fixture', STAGING_SUPABASE_URL: 'https://fixture.supabase.co', STAGING_SUPABASE_SERVICE_ROLE_KEY: 'synthetic' };

it('never follows a redirect when reading or writing a private case', async () => {
  const upstream = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json([]))
    .mockResolvedValueOnce(new Response(null, { status: 307, headers: { Location: 'https://redirect.invalid' } }));
  const rest = createRest(env, upstream);
  await expect(rest('GET', 'accounts?select=id')).resolves.toEqual([]);
  await expect(rest('POST', 'chatbot_sessions', [{}])).rejects.toMatchObject({ code: 'CASE_DATABASE_UNAVAILABLE' });
  expect(upstream).toHaveBeenCalledTimes(2);
  for (const [url, init] of upstream.mock.calls) {
    expect(String(url)).toMatch(/^https:\/\/fixture\.supabase\.co\/rest\/v1\//);
    expect(init?.redirect).toBe('manual');
  }
});

function fakeSupabase(options: { failTable?: string; accounts?: any[] } = {}) {
  const tables: Record<string, any[]> = {
    accounts: options.accounts ?? [],
    clients: [],
    navigator_matters: [],
    navigator_matter_members: [],
  };
  let seq = 0;
  const id = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
  const calls: { method: string; path: string; body?: any }[] = [];
  const fetcher = vi.fn(async (input: any, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.pathname.replace('/rest/v1/', '');
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path: path + url.search, body });
    const table = path.split('?')[0];
    if (options.failTable && table === options.failTable) return new Response('secret table detail', { status: 500 });
    const eqFilters = [...url.searchParams.entries()].filter(([, v]) => v.startsWith('eq.')).map(([k, v]) => [k, decodeURIComponent(v.slice(3))] as const);
    const match = (row: any) => eqFilters.every(([k, v]) => k === 'select' || String(row[k]) === v);
    if (path === 'rpc/create_navigator_matter_with_owner') {
      const account = tables.accounts.find(a => a.firebase_uid === body.p_firebase_uid);
      const client = tables.clients.find(c => c.id === body.p_client_id && c.account_id === account?.id);
      if (!account || !client) return Response.json({ message: 'client does not belong' }, { status: 400 });
      const matter = { id: id(), account_id: account.id, client_id: client.id, title: body.p_title, description: body.p_description, created_at: 'T0', updated_at: 'T0' };
      tables.navigator_matters.push(matter);
      tables.navigator_matter_members.push({ id: id(), matter_id: matter.id, account_id: account.id, role: 'OWNER' });
      return Response.json(matter);
    }
    if (table === 'accounts') {
      if (method === 'POST') {
        const b = body[0];
        if (!tables.accounts.some(a => a.firebase_uid === b.firebase_uid)) tables.accounts.push({ id: id(), status: 'active', ...b });
        return new Response(null, { status: 201 });
      }
      return Response.json(tables.accounts.filter(match).map(a => ({ id: a.id, status: a.status, primary_role: a.primary_role })));
    }
    if (table === 'clients') {
      if (method === 'POST') { const row = { id: id(), ...body }; tables.clients.push(row); return Response.json([row]); }
      return Response.json(tables.clients.filter(match).map(c => ({ id: c.id })));
    }
    if (table === 'navigator_matter_members') {
      return Response.json(tables.navigator_matter_members.filter(match).map(m => {
        const matter = tables.navigator_matters.find(x => x.id === m.matter_id);
        return url.searchParams.get('select')?.includes('navigator_matters(')
          ? { matter_id: m.matter_id, role: m.role, navigator_matters: matter }
          : { matter_id: m.matter_id };
      }));
    }
    if (table === 'navigator_matters' && method === 'PATCH') {
      const rows = tables.navigator_matters.filter(match);
      rows.forEach(r => Object.assign(r, body));
      return Response.json(rows);
    }
    return Response.json([]);
  }) as unknown as typeof fetch;
  return { tables, fetcher, calls };
}

const verified = (uid: string) => async () => ({ status: 'verified' as const, uid, email: `${uid}@example.test`, emailVerified: true });
const req = (method: string, path: string, body?: unknown) => new Request('https://preview.test' + path, {
  method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
});

describe('native parent case routes', () => {
  it('creates a case from a name alone, filed under one reused "My cases" client with an OWNER membership', async () => {
    const db = fakeSupabase();
    const first = await handleCreateCase(req('POST', '/api/workspace/cases', { title: '  CAS file 2026 ' }), env, { fetcher: db.fetcher, authenticate: verified('parentA') });
    expect(first.status).toBe(201);
    const body = await first.json();
    expect(body.matter).toMatchObject({ title: 'CAS file 2026' });
    const second = await handleCreateCase(req('POST', '/api/workspace/cases', { title: 'Second' }), env, { fetcher: db.fetcher, authenticate: verified('parentA') });
    expect((await second.json()).matter.clientId).toBe(body.matter.clientId);
    expect(db.tables.clients.filter(c => c.name === 'My cases')).toHaveLength(1);
    expect(db.tables.navigator_matter_members.filter(m => m.role === 'OWNER')).toHaveLength(2);
    expect(db.tables.accounts[0]).toMatchObject({ firebase_uid: 'parentA', primary_role: 'parent' });
  });

  it('provisions a missing account as a parent, never with a browser-supplied role or account', async () => {
    const db = fakeSupabase();
    await handleCreateCase(req('POST', '/api/workspace/cases', { title: 'x', role: 'ADMIN', accountId: 'spoof', primary_role: 'ADMIN' }), env, { fetcher: db.fetcher, authenticate: verified('parentA') });
    expect(db.tables.accounts).toHaveLength(1);
    expect(db.tables.accounts[0].primary_role).toBe('parent');
    expect(JSON.stringify(db.calls)).not.toContain('spoof');
    expect(JSON.stringify(db.calls)).not.toContain('ADMIN');
  });

  it('refuses a suspended account without writing a case', async () => {
    const db = fakeSupabase({ accounts: [{ id: 'acc', firebase_uid: 'parentA', status: 'suspended', primary_role: 'parent' }] });
    const res = await handleCreateCase(req('POST', '/api/workspace/cases', { title: 'x' }), env, { fetcher: db.fetcher, authenticate: verified('parentA') });
    expect(res.status).toBe(403);
    expect(db.tables.navigator_matters).toHaveLength(0);
  });

  it.each([{}, { title: 12 }, { title: '   ' }, { title: 'x'.repeat(201) }, []])('rejects invalid names %j before any database call', async body => {
    const db = fakeSupabase();
    const res = await handleCreateCase(req('POST', '/api/workspace/cases', body), env, { fetcher: db.fetcher, authenticate: verified('parentA') });
    expect(res.status).toBe(400);
    expect(db.fetcher).not.toHaveBeenCalled();
  });

  it('requires a verified sign-in before any database read', async () => {
    const db = fakeSupabase();
    const res = await handleCreateCase(req('POST', '/api/workspace/cases', { title: 'x' }), env, {
      fetcher: db.fetcher, authenticate: async () => ({ status: 'denied' as const }),
    });
    expect(res.status).toBe(401);
    expect(db.fetcher).not.toHaveBeenCalled();
  });

  it('lists only the signed-in account\'s own cases', async () => {
    const db = fakeSupabase();
    await handleCreateCase(req('POST', '/api/workspace/cases', { title: 'A case' }), env, { fetcher: db.fetcher, authenticate: verified('parentA') });
    await handleCreateCase(req('POST', '/api/workspace/cases', { title: 'B case' }), env, { fetcher: db.fetcher, authenticate: verified('parentB') });
    const res = await handleListCases(req('GET', '/api/review-matters'), env, { fetcher: db.fetcher, authenticate: verified('parentA') });
    const body = await res.json();
    expect(body.items.map((i: any) => i.title)).toEqual(['A case']);
    expect(body.next).toBeNull();
  });

  it('renames an owned case', async () => {
    const db = fakeSupabase();
    const created = await (await handleCreateCase(req('POST', '/api/workspace/cases', { title: 'Old' }), env, { fetcher: db.fetcher, authenticate: verified('parentA') })).json();
    const res = await handleRenameCase(req('PATCH', '/api/workspace/cases/' + created.matter.id, { title: 'New name' }), env, created.matter.id, { fetcher: db.fetcher, authenticate: verified('parentA') });
    expect(res.status).toBe(200);
    expect((await res.json()).matter.title).toBe('New name');
  });

  it('will not rename another account\'s case, and issues no write for it', async () => {
    const db = fakeSupabase();
    const created = await (await handleCreateCase(req('POST', '/api/workspace/cases', { title: 'Mine' }), env, { fetcher: db.fetcher, authenticate: verified('parentA') })).json();
    db.calls.length = 0;
    const res = await handleRenameCase(req('PATCH', '/api/workspace/cases/' + created.matter.id, { title: 'Hijack' }), env, created.matter.id, { fetcher: db.fetcher, authenticate: verified('parentB') });
    expect(res.status).toBe(404);
    expect(db.tables.navigator_matters[0].title).toBe('Mine');
    expect(db.calls.some(c => c.method === 'PATCH')).toBe(false);
  });

  it('rejects a malformed case identifier without a database call', async () => {
    const db = fakeSupabase();
    const res = await handleRenameCase(req('PATCH', '/api/workspace/cases/not-a-uuid', { title: 'x' }), env, 'not-a-uuid', { fetcher: db.fetcher, authenticate: verified('parentA') });
    expect(res.status).toBe(404);
    expect(db.fetcher).not.toHaveBeenCalled();
  });

  it('fails closed on a database outage without leaking database detail', async () => {
    const db = fakeSupabase({ failTable: 'navigator_matter_members' });
    await handleCreateCase(req('POST', '/api/workspace/cases', { title: 'x' }), env, { fetcher: db.fetcher, authenticate: verified('parentA') });
    const res = await handleListCases(req('GET', '/api/review-matters'), env, { fetcher: db.fetcher, authenticate: verified('parentA') });
    expect(res.status).toBe(503);
    expect(JSON.stringify(await res.json())).not.toContain('secret');
  });

  it('is registered in the native route map with the methods its modules export', () => {
    expect(NATIVE_API_ROUTES['/api/workspace/cases']).toEqual(['GET', 'POST']);
    expect(NATIVE_API_ROUTES['/api/review-matters']).toEqual(['GET']);
    expect(typeof createRoute).toBe('function');
    expect(typeof renameRoute).toBe('function');
    expect(typeof listRoute).toBe('function');
  });
});
