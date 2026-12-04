import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { handleCreateCase } from '../functions/api/_parent-cases';
import { handleAnalysisSync, handleListItems, handleSetParentNote } from '../functions/api/_case-items';
import { mapAnalysisToWorkspace } from '../src/utils/caseWorkspace/analysisToWorkspace';

// Offline double of the staging PostgREST surface for case items. It proves request shapes, filters,
// the unique-key behaviour and ownership. It is NOT a PostgreSQL test: the SQL is unverified until it
// is applied to a disposable database.
const env = { FIREBASE_PROJECT_ID: 'fixture', STAGING_SUPABASE_URL: 'https://fixture.supabase.co', STAGING_SUPABASE_SERVICE_ROLE_KEY: 'synthetic' };
const fixture = resolve(__dirname, '..', 'eval', 'parent-report-fixture');
const affidavit = readFileSync(resolve(fixture, 'synthetic-affidavit.md'), 'utf8');
const raw = JSON.parse(readFileSync(resolve(fixture, 'raw-analysis.json'), 'utf8'));

function fakeSupabase(options: { failTable?: string } = {}) {
  const t: Record<string, any[]> = { accounts: [], clients: [], navigator_matters: [], navigator_matter_members: [], navigator_case_items: [], navigator_case_documents: [], navigator_case_analysis_syncs: [] };
  let seq = 0;
  const id = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
  const fetcher = vi.fn(async (input: any, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.pathname.replace('/rest/v1/', '');
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const table = path.split('?')[0];
    const prefer = String((init?.headers as any)?.Prefer ?? '');
    if (options.failTable && table === options.failTable && method === 'POST') return new Response('db detail', { status: 500 });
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
    if (table === 'navigator_case_documents') return Response.json(t.navigator_case_documents.filter(match));
    if (table === 'navigator_case_items') {
      if (method === 'POST') {
        const onConflict = url.searchParams.get('on_conflict');
        expect(onConflict).toBe('matter_id,fingerprint,content_hash');
        const inserted: any[] = [];
        for (const row of body as any[]) {
          const clash = t.navigator_case_items.some(r => r.matter_id === row.matter_id && r.fingerprint === row.fingerprint && r.content_hash === row.content_hash);
          if (clash && prefer.includes('ignore-duplicates')) continue;
          const stored = { id: id(), created_at: 'T1', parent_note: null, ...row };
          t.navigator_case_items.push(stored); inserted.push(stored);
        }
        return Response.json(inserted);
      }
      if (method === 'PATCH') {
        const rows = t.navigator_case_items.filter(match);
        rows.forEach(r => Object.assign(r, body));
        return Response.json(rows);
      }
      return Response.json(t.navigator_case_items.filter(match));
    }
    if (table === 'navigator_case_analysis_syncs') {
      if (method === 'POST') {
        const row = body[0];
        if (!t.navigator_case_analysis_syncs.some(r => r.matter_id === row.matter_id && r.analysis_id === row.analysis_id)) t.navigator_case_analysis_syncs.push(row);
        return new Response(null, { status: 201 });
      }
      return Response.json(t.navigator_case_analysis_syncs.filter(match));
    }
    return Response.json([]);
  }) as unknown as typeof fetch;
  return { t, fetcher };
}

const verified = (uid: string) => async () => ({ status: 'verified' as const, uid, email: null, emailVerified: true });
const deps = (f: ReturnType<typeof fakeSupabase>, uid = 'parentA') => ({ fetcher: f.fetcher, authenticate: verified(uid) });
const json = (method: string, body?: unknown) => new Request('https://preview.test/x', { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });

async function newCase(f: ReturnType<typeof fakeSupabase>, uid = 'parentA') {
  const res = await handleCreateCase(json('POST', { title: 'CAS file' }), env, deps(f, uid));
  return (await res.json()).matter.id as string;
}

function itemsFor(mode: 'basic' | 'deep', analysisId: string, source = raw) {
  const mapped = mapAnalysisToWorkspace(source, { documentId: 'doc-affidavit', text: affidavit }, { id: analysisId, mode }).items;
  return { analysisId, mode, documentId: 'doc-affidavit', items: JSON.parse(JSON.stringify(mapped)) };
}

describe('case items: analyzer synchronization (offline)', () => {
  it('stores the analysed points with page, paragraph and verbatim quotation intact', async () => {
    const f = fakeSupabase();
    const matterId = await newCase(f);
    const res = await handleAnalysisSync(json('POST', itemsFor('basic', 'run-1')), env, matterId, deps(f));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ alreadySynced: false });
    expect(body.inserted).toBeGreaterThan(0);
    const proc = f.t.navigator_case_items.find(r => r.kind === 'PROCEDURAL_CONCERN');
    expect(proc).toMatchObject({ quote: 'No warrant was produced to the Respondent.', page_number: 3, paragraph_number: 6, verification: 'VERBATIM_IN_DOCUMENT' });
  });

  it('repeating the same analysis changes nothing', async () => {
    const f = fakeSupabase();
    const matterId = await newCase(f);
    await handleAnalysisSync(json('POST', itemsFor('basic', 'run-1')), env, matterId, deps(f));
    const before = f.t.navigator_case_items.length;
    const again = await (await handleAnalysisSync(json('POST', itemsFor('basic', 'run-1')), env, matterId, deps(f))).json();
    expect(again.alreadySynced).toBe(true);
    expect(f.t.navigator_case_items.length).toBe(before);
  });

  it('a Deep Scan of the same document adds no duplicate points', async () => {
    const f = fakeSupabase();
    const matterId = await newCase(f);
    await handleAnalysisSync(json('POST', itemsFor('basic', 'run-basic')), env, matterId, deps(f));
    const before = f.t.navigator_case_items.length;
    const deep = await (await handleAnalysisSync(json('POST', itemsFor('deep', 'run-deep')), env, matterId, deps(f))).json();
    expect(f.t.navigator_case_items.length).toBe(before);
    expect(deep.duplicates).toBeGreaterThan(0);
    expect(deep.inserted).toBe(0);
  });

  it('keeps reworded wording as a conflict linked to the earlier point, never overwriting it', async () => {
    const f = fakeSupabase();
    const matterId = await newCase(f);
    await handleAnalysisSync(json('POST', itemsFor('basic', 'run-basic')), env, matterId, deps(f));
    const original = f.t.navigator_case_items.find(r => r.kind === 'PROCEDURAL_CONCERN');
    const reworded = JSON.parse(JSON.stringify(raw));
    reworded.redFlags[0].explanation = 'A different reading of the same passage.';
    const res = await (await handleAnalysisSync(json('POST', itemsFor('deep', 'run-deep', reworded)), env, matterId, deps(f))).json();
    expect(res.conflicts).toBe(1);
    const conflict = f.t.navigator_case_items.find(r => r.conflict_of === original.id);
    expect(conflict).toBeDefined();
    expect(original.description).not.toBe(conflict.description);
  });

  it('recomputes identity on the server, ignoring any fingerprint the browser sends', async () => {
    const f = fakeSupabase();
    const matterId = await newCase(f);
    const payload = itemsFor('basic', 'run-1');
    payload.items = payload.items.map((i: any) => ({ ...i, fingerprint: 'deadbeef', contentHash: 'cafebabe' }));
    await handleAnalysisSync(json('POST', payload), env, matterId, deps(f));
    expect(f.t.navigator_case_items.some(r => r.fingerprint === 'deadbeef')).toBe(false);
  });

  it('takes the analysis mode from the envelope, not from an individual item', async () => {
    const f = fakeSupabase();
    const matterId = await newCase(f);
    const payload = itemsFor('basic', 'run-1');
    payload.items = payload.items.map((i: any) => ({ ...i, analysisMode: 'deep' }));
    await handleAnalysisSync(json('POST', payload), env, matterId, deps(f));
    expect(f.t.navigator_case_items.every(r => r.analysis_mode === 'basic')).toBe(true);
  });

  it('rejects an unknown kind or an unverified quotation without writing anything', async () => {
    const f = fakeSupabase();
    const matterId = await newCase(f);
    const bad = itemsFor('basic', 'run-1');
    bad.items = [{ ...bad.items[0], kind: 'SCORE' }];
    expect((await handleAnalysisSync(json('POST', bad), env, matterId, deps(f))).status).toBe(400);
    const badQuote = itemsFor('basic', 'run-2');
    badQuote.items = [{ ...badQuote.items[0], verification: 'ANALYZER_ASSERTION', quote: 'x' }];
    expect((await handleAnalysisSync(json('POST', badQuote), env, matterId, deps(f))).status).toBe(400);
    expect(f.t.navigator_case_items).toHaveLength(0);
  });

  it('caps a single sync at 500 items', async () => {
    const f = fakeSupabase();
    const matterId = await newCase(f);
    const payload = { analysisId: 'run-x', mode: 'basic', documentId: 'd', items: new Array(501).fill({}) };
    expect((await handleAnalysisSync(json('POST', payload), env, matterId, deps(f))).status).toBe(400);
  });

  it('refuses to sync into another account\'s case and writes nothing', async () => {
    const f = fakeSupabase();
    const matterId = await newCase(f, 'parentA');
    const res = await handleAnalysisSync(json('POST', itemsFor('basic', 'run-1')), env, matterId, deps(f, 'parentB'));
    expect(res.status).toBe(404);
    expect(f.t.navigator_case_items).toHaveLength(0);
  });

  it('recovers after a failed sync log write: retry adds no duplicates and records the sync', async () => {
    const f = fakeSupabase({ failTable: 'navigator_case_analysis_syncs' });
    const matterId = await newCase(f);
    const first = await handleAnalysisSync(json('POST', itemsFor('basic', 'run-1')), env, matterId, deps(f));
    expect(first.status).toBe(503);
    const rowsAfterFailure = f.t.navigator_case_items.length;
    expect(rowsAfterFailure).toBeGreaterThan(0);
    // Simulate the outage ending: a new fetcher that allows the sync log write.
    const healthy = fakeSupabase();
    healthy.t.accounts.push(...f.t.accounts);
    healthy.t.clients.push(...f.t.clients);
    healthy.t.navigator_matters.push(...f.t.navigator_matters);
    healthy.t.navigator_matter_members.push(...f.t.navigator_matter_members);
    healthy.t.navigator_case_items.push(...f.t.navigator_case_items);
    const retry = await (await handleAnalysisSync(json('POST', itemsFor('basic', 'run-1')), env, matterId, deps(healthy))).json();
    expect(retry.inserted).toBe(0);
    expect(healthy.t.navigator_case_items.length).toBe(rowsAfterFailure);
    expect(healthy.t.navigator_case_analysis_syncs).toHaveLength(1);
  });

  it('lists only the owner\'s items and never another account\'s', async () => {
    const f = fakeSupabase();
    const matterId = await newCase(f, 'parentA');
    await handleAnalysisSync(json('POST', itemsFor('basic', 'run-1')), env, matterId, deps(f, 'parentA'));
    const mine = await (await handleListItems(new Request('https://preview.test/x'), env, matterId, deps(f, 'parentA'))).json();
    expect(mine.items.length).toBeGreaterThan(0);
    const theirs = await handleListItems(new Request('https://preview.test/x'), env, matterId, deps(f, 'parentB'));
    expect(theirs.status).toBe(404);
  });

  it('keeps the parent\'s note when the same analysis is synced again or a conflict arrives', async () => {
    const f = fakeSupabase();
    const matterId = await newCase(f);
    await handleAnalysisSync(json('POST', itemsFor('basic', 'run-basic')), env, matterId, deps(f));
    const target = f.t.navigator_case_items.find(r => r.kind === 'PROCEDURAL_CONCERN');
    const noted = await handleSetParentNote(json('PATCH', { parentNote: 'Ask about the warrant on the call.' }), env, matterId, target.id, deps(f));
    expect(noted.status).toBe(200);
    const reworded = JSON.parse(JSON.stringify(raw));
    reworded.redFlags[0].explanation = 'Another reading.';
    await handleAnalysisSync(json('POST', itemsFor('deep', 'run-deep', reworded)), env, matterId, deps(f));
    expect(target.parent_note).toBe('Ask about the warrant on the call.');
    expect(target.quote).toBe('No warrant was produced to the Respondent.');
  });

  it('will not let another account write a note, and leaves the original unchanged', async () => {
    const f = fakeSupabase();
    const matterId = await newCase(f, 'parentA');
    await handleAnalysisSync(json('POST', itemsFor('basic', 'run-1')), env, matterId, deps(f, 'parentA'));
    const target = f.t.navigator_case_items[0];
    const res = await handleSetParentNote(json('PATCH', { parentNote: 'hijack' }), env, matterId, target.id, deps(f, 'parentB'));
    expect(res.status).toBe(404);
    expect(target.parent_note).toBeNull();
  });

  it('links new points to the live original that has the same extracted text, and leaves others unlinked', async () => {
    const f = fakeSupabase();
    const matterId = await newCase(f);
    f.t.navigator_case_documents.push(
      { id: 'doc-record-1', matter_id: matterId, point_key: 'doc-affidavit', deleted_at: null, created_at: 'T0' },
    );
    await handleAnalysisSync(json('POST', itemsFor('basic', 'run-link')), env, matterId, deps(f));
    expect(f.t.navigator_case_items.length).toBeGreaterThan(0);
    expect(f.t.navigator_case_items.every(r => r.document_record_id === 'doc-record-1')).toBe(true);
  });

  it('keeps points unlinked when no original has been uploaded yet', async () => {
    const f = fakeSupabase();
    const matterId = await newCase(f);
    await handleAnalysisSync(json('POST', itemsFor('basic', 'run-unlinked')), env, matterId, deps(f));
    expect(f.t.navigator_case_items.length).toBeGreaterThan(0);
    expect(f.t.navigator_case_items.every(r => r.document_record_id === null)).toBe(true);
  });
});
