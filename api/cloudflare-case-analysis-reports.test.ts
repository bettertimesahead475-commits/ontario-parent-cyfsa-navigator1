import { describe, expect, it, vi } from 'vitest';
import { handleCreateCase } from '../functions/api/_parent-cases';
import { handleListAnalysisReports, handleSaveAnalysisReport, MAX_REPORT_BYTES, type ReportStore } from '../functions/api/_case-analysis-reports';

// Offline double of the PostgREST surface needed for accounts, clients, matters and membership, plus an in-memory
// report store. It proves owner checks, key construction, idempotency and the absence of credit calls. It is NOT a
// database test: the case tables are unverified until they are applied to a disposable database.
const env = { FIREBASE_PROJECT_ID: 'fixture', STAGING_SUPABASE_URL: 'https://fixture.supabase.co', STAGING_SUPABASE_SERVICE_ROLE_KEY: 'synthetic' };
const DOC = 'doc-1a2b3c4d';
const ANALYSIS = 'basic-9f8e7d6c';
const REPORT = { summary: 'Synthetic report', sections: [{ title: 'Synthetic', body: 'Synthetic text only.' }] };

function fakeSupabase() {
  const t: Record<string, any[]> = { accounts: [], clients: [], navigator_matters: [], navigator_matter_members: [] };
  let seq = 0;
  const id = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
  const fetcher = vi.fn(async (input: any, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.pathname.replace('/rest/v1/', '');
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const table = path.split('?')[0];
    const eq = [...url.searchParams.entries()].filter(([k, v]) => v.startsWith('eq.') && k !== 'select').map(([k, v]) => [k, decodeURIComponent(v.slice(3))] as const);
    const match = (row: any) => eq.every(([k, v]) => String(row[k]) === v);
    if (path === 'rpc/create_navigator_matter_with_owner') {
      const account = t.accounts.find(a => a.firebase_uid === body.p_firebase_uid);
      const client = t.clients.find(c => c.id === body.p_client_id && c.account_id === account?.id);
      if (!account || !client) return Response.json({}, { status: 400 });
      const m = { id: id(), account_id: account.id, client_id: client.id, title: body.p_title, description: null, created_at: 'T0', updated_at: 'T0' };
      t.navigator_matters.push(m);
      t.navigator_matter_members.push({ id: id(), matter_id: m.id, account_id: account.id, role: 'OWNER' });
      return Response.json(m);
    }
    if (table === 'accounts') {
      if (method === 'POST') { const b = body[0]; if (!t.accounts.some(a => a.firebase_uid === b.firebase_uid)) t.accounts.push({ id: id(), status: 'active', ...b }); return new Response(null, { status: 201 }); }
      return Response.json(t.accounts.filter(match).map(a => ({ id: a.id, status: a.status, primary_role: a.primary_role })));
    }
    if (table === 'clients') {
      if (method === 'POST') { const row = { id: id(), ...body }; t.clients.push(row); return Response.json([row]); }
      return Response.json(t.clients.filter(match).map(c => ({ id: c.id })));
    }
    if (table === 'navigator_matter_members') return Response.json(t.navigator_matter_members.filter(match).map(m => ({ matter_id: m.matter_id })));
    return Response.json([]);
  }) as unknown as typeof fetch;
  return { t, fetcher };
}

function memoryReportStore() {
  const objects = new Map<string, string>();
  const store: ReportStore = {
    async putOnce(key, json) { if (objects.has(key)) return 'exists'; objects.set(key, json); return 'created'; },
    async list(prefix) { return [...objects.keys()].filter(k => k.startsWith(prefix)).map(k => k.slice(prefix.length)); },
    async get(key) { const v = objects.get(key); return v === undefined ? null : JSON.parse(v); },
  };
  return { objects, store };
}

const verified = (uid: string) => async () => ({ status: 'verified' as const, uid, email: null, emailVerified: true });
const json = (method: string, body?: unknown) => new Request('https://preview.test/x', { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
const reportBody = (over: Record<string, unknown> = {}) => ({ documentId: DOC, analysisId: ANALYSIS, mode: 'basic', report: REPORT, ...over });

async function caseFor(f: ReturnType<typeof fakeSupabase>, uid: string) {
  const res = await handleCreateCase(json('POST', { title: 'Synthetic case' }), env, { fetcher: f.fetcher, authenticate: verified(uid) });
  return (await res.json()).matter.id as string;
}

describe('case analysis reports (offline)', () => {
  it('saves a full report under the verified account and matter', async () => {
    const f = fakeSupabase();
    const matterId = await caseFor(f, 'parentA');
    const { objects, store } = memoryReportStore();
    const res = await handleSaveAnalysisReport(json('POST', reportBody()), env, matterId, { fetcher: f.fetcher, authenticate: verified('parentA'), reportStore: store });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ saved: true, alreadySaved: false });
    const accountId = f.t.accounts[0].id;
    expect([...objects.keys()]).toEqual([`reports/${accountId}/${matterId}/${DOC}/${ANALYSIS}.json`]);
  });

  it('repeating the same analysis is create-once: reports alreadySaved and never overwrites the stored report', async () => {
    const f = fakeSupabase();
    const matterId = await caseFor(f, 'parentA');
    const { objects, store } = memoryReportStore();
    const deps = { fetcher: f.fetcher, authenticate: verified('parentA'), reportStore: store };
    await handleSaveAnalysisReport(json('POST', reportBody()), env, matterId, deps);
    const first = [...objects.values()][0];
    const again = await handleSaveAnalysisReport(json('POST', reportBody({ report: { summary: 'changed' } })), env, matterId, deps);
    expect(await again.json()).toEqual({ saved: true, alreadySaved: true });
    expect([...objects.values()][0]).toBe(first);
  });

  it('refuses to save into another account\'s matter and stores nothing', async () => {
    const f = fakeSupabase();
    const matterId = await caseFor(f, 'parentA');
    const { objects, store } = memoryReportStore();
    const res = await handleSaveAnalysisReport(json('POST', reportBody()), env, matterId, { fetcher: f.fetcher, authenticate: verified('parentB'), reportStore: store });
    expect(res.status).toBe(404);
    expect(objects.size).toBe(0);
  });

  it('lists only the caller\'s own reports, and refuses a list for another account\'s matter', async () => {
    const f = fakeSupabase();
    const matterA = await caseFor(f, 'parentA');
    const { store } = memoryReportStore();
    await handleSaveAnalysisReport(json('POST', reportBody()), env, matterA, { fetcher: f.fetcher, authenticate: verified('parentA'), reportStore: store });
    const own = await handleListAnalysisReports(new Request(`https://preview.test/x?documentId=${DOC}`), env, matterA, { fetcher: f.fetcher, authenticate: verified('parentA'), reportStore: store });
    const listed = await own.json() as { reports: { analysisId: string; report: unknown }[] };
    expect(listed.reports).toHaveLength(1);
    expect(listed.reports[0]).toMatchObject({ analysisId: ANALYSIS, report: REPORT });
    const foreign = await handleListAnalysisReports(new Request(`https://preview.test/x?documentId=${DOC}`), env, matterA, { fetcher: f.fetcher, authenticate: verified('parentB'), reportStore: store });
    expect(foreign.status).toBe(404);
  });

  it('skips a stored record whose identity does not match its path', async () => {
    const f = fakeSupabase();
    const matterId = await caseFor(f, 'parentA');
    const { objects, store } = memoryReportStore();
    const accountId = f.t.accounts[0].id;
    objects.set(`reports/${accountId}/${matterId}/${DOC}/${ANALYSIS}.json`, JSON.stringify({ analysisId: 'basic-00000000', documentId: DOC, mode: 'basic', report: REPORT }));
    const res = await handleListAnalysisReports(new Request(`https://preview.test/x?documentId=${DOC}`), env, matterId, { fetcher: f.fetcher, authenticate: verified('parentA'), reportStore: store });
    expect(await res.json()).toEqual({ reports: [] });
  });

  it('rejects bad identifiers, a bad mode and an oversized report, without writing', async () => {
    const f = fakeSupabase();
    const matterId = await caseFor(f, 'parentA');
    const { objects, store } = memoryReportStore();
    const deps = { fetcher: f.fetcher, authenticate: verified('parentA'), reportStore: store };
    expect((await handleSaveAnalysisReport(json('POST', reportBody({ documentId: '../../x' })), env, matterId, deps)).status).toBe(400);
    expect((await handleSaveAnalysisReport(json('POST', reportBody({ analysisId: 'x/../y' })), env, matterId, deps)).status).toBe(400);
    expect((await handleSaveAnalysisReport(json('POST', reportBody({ mode: 'forensic' })), env, matterId, deps)).status).toBe(400);
    const big = { summary: 'x'.repeat(MAX_REPORT_BYTES + 10) };
    expect((await handleSaveAnalysisReport(json('POST', reportBody({ report: big })), env, matterId, deps)).status).toBe(413);
    expect(objects.size).toBe(0);
  });

  it('saving and listing a report never calls a credit or entitlement function', async () => {
    const f = fakeSupabase();
    const matterId = await caseFor(f, 'parentA');
    const { store } = memoryReportStore();
    const spy = f.fetcher as unknown as { mock: { calls: unknown[][] } };
    const before = spy.mock.calls.length;
    const deps = { fetcher: f.fetcher, authenticate: verified('parentA'), reportStore: store };
    await handleSaveAnalysisReport(json('POST', reportBody()), env, matterId, deps);
    await handleSaveAnalysisReport(json('POST', reportBody()), env, matterId, deps);
    await handleListAnalysisReports(new Request(`https://preview.test/x?documentId=${DOC}`), env, matterId, deps);
    const urls = spy.mock.calls.slice(before).map(c => String(c[0]));
    expect(urls.filter(u => u.includes('/rpc/'))).toEqual([]);
    expect(urls.length).toBeGreaterThan(0);
  });
});
