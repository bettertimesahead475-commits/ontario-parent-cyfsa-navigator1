import { describe, expect, it, vi } from 'vitest';
import { handleCreateCase, handleListCases } from '../../../functions/api/_parent-cases';
import {
  handleDocumentFile, handleDocumentText, handleListDocuments, handleUploadDocument, type ObjectStore,
} from '../../../functions/api/_case-documents';
import { handleListAnalysisReports, handleSaveAnalysisReport, type ReportStore } from '../../../functions/api/_case-analysis-reports';
import { attachOriginalDocument, documentKeyFor, prepareAnalysisSync, sendReportSync, type SyncStorage } from './syncClient';
import {
  categoryForName, loadAccountDocuments, matchesAccountDocument, mergeLoaded, MOVED_KEY_PREFIX, planMove,
  serverFilename, type CabinetFile,
} from './accountCabinet';
import { runAccountCabinetSync, type AccountCabinetDeps } from '../../hooks/useAccountCabinet';

// Two browsers against the real Cloudflare route handlers, over an in-memory PostgREST subset and in-memory private
// stores. Synthetic documents only. This proves the browser logic and the routes work together across devices and
// accounts. It does not prove the live bucket, RLS or SQL; those are checked when the migration is applied.
const env = { FIREBASE_PROJECT_ID: 'fixture', STAGING_SUPABASE_URL: 'https://fixture.supabase.co', STAGING_SUPABASE_SERVICE_ROLE_KEY: 'synthetic' };
const PDF = Buffer.from('%PDF-1.4\nsynthetic affidavit\n%%EOF');
const PDF_TEXT = 'Synthetic affidavit. Page 1. Nothing real.';
const NOTE_TEXT = 'Synthetic visit note. Nothing real.';
const BASIC = { summary: 'Synthetic quick review', redFlags: [{ title: 'Synthetic flag', quote: 'Page 1' }] };
const DEEP = { summary: 'Synthetic deep scan', findings: [{ title: 'Synthetic finding' }] };

function fakeBackend() {
  const t: Record<string, any[]> = {
    accounts: [], clients: [], navigator_matters: [], navigator_matter_members: [], navigator_case_documents: [], navigator_case_items: [],
  };
  let seq = 0;
  const id = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
  const fetcher = vi.fn(async (input: any, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.pathname.replace('/rest/v1/', '');
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const table = path.split('?')[0];
    const filters = [...url.searchParams.entries()].filter(([k]) => !['select', 'order', 'limit'].includes(k));
    const match = (row: any) => filters.every(([k, v]) => {
      if (v === 'is.null') return row[k] === null || row[k] === undefined;
      if (v.startsWith('eq.')) return String(row[k]) === decodeURIComponent(v.slice(3));
      return true;
    });
    if (path === 'rpc/create_navigator_matter_with_owner') {
      const account = t.accounts.find(a => a.firebase_uid === body.p_firebase_uid);
      const m = { id: id(), account_id: account.id, title: body.p_title, created_at: 'T0', updated_at: 'T0' };
      t.navigator_matters.push(m);
      t.navigator_matter_members.push({ matter_id: m.id, account_id: account.id, role: 'OWNER' });
      return Response.json(m);
    }
    if (table === 'accounts') {
      if (method === 'POST') {
        const row = body[0];
        if (!t.accounts.some(a => a.firebase_uid === row.firebase_uid)) t.accounts.push({ id: id(), status: 'active', primary_role: 'parent', ...row });
        return new Response(null, { status: 201 });
      }
      return Response.json(t.accounts.filter(match).map(a => ({ id: a.id, status: a.status, primary_role: a.primary_role })));
    }
    if (table === 'clients') {
      if (method === 'POST') { const row = { id: id(), ...body }; t.clients.push(row); return Response.json([row]); }
      return Response.json(t.clients.filter(match).map(c => ({ id: c.id })));
    }
    if (table === 'navigator_matter_members') {
      return Response.json(t.navigator_matter_members.filter(match).map(m => ({
        matter_id: m.matter_id, role: m.role, navigator_matters: t.navigator_matters.find(x => x.id === m.matter_id) ?? null,
      })));
    }
    if (table === 'navigator_case_documents') {
      if (method === 'POST') {
        const row = { id: id(), created_at: new Date().toISOString(), deleted_at: null, text_storage_path: null, ...body };
        if (t.navigator_case_documents.some(r => !r.deleted_at && r.matter_id === row.matter_id && r.sha256 === row.sha256)) return Response.json({}, { status: 409 });
        t.navigator_case_documents.push(row);
        return Response.json([row]);
      }
      if (method === 'PATCH') { const rows = t.navigator_case_documents.filter(match); rows.forEach(r => Object.assign(r, body)); return Response.json(rows); }
      return Response.json(t.navigator_case_documents.filter(match));
    }
    if (table === 'navigator_case_items') {
      if (method === 'PATCH') return Response.json([]);
      return Response.json([]);
    }
    return Response.json([]);
  }) as unknown as typeof fetch;

  const files = new Map<string, Uint8Array>();
  const store: ObjectStore = {
    put: async (key, bytes) => { if (files.has(key)) throw new Error('exists'); files.set(key, bytes); },
    get: async key => (files.has(key) ? new Response(files.get(key)) : null),
    remove: async keys => { keys.forEach(k => files.delete(k)); },
  };
  const reports = new Map<string, string>();
  const reportStore: ReportStore = {
    async putOnce(key, json) { if (reports.has(key)) return 'exists'; reports.set(key, json); return 'created'; },
    async list(prefix) { return [...reports.keys()].filter(k => k.startsWith(prefix)).map(k => k.slice(prefix.length)); },
    async get(key) { const v = reports.get(key); return v === undefined ? null : JSON.parse(v); },
  };

  /** The browser's apiFetch for one signed-in account, routed to the real handlers. */
  const apiFor = (uid: string) => {
    const deps = { fetcher, authenticate: async () => ({ status: 'verified' as const, uid, email: null, emailVerified: true }), store, reportStore };
    return vi.fn(async (path: string, init?: RequestInit) => {
      const request = new Request(`https://preview.test${path}`, init);
      const { pathname } = new URL(request.url);
      const method = request.method;
      if (pathname === '/api/review-matters') return handleListCases(request, env, deps);
      if (pathname === '/api/workspace/cases' && method === 'POST') return handleCreateCase(request, env, deps);
      const m = /^\/api\/workspace\/cases\/([^/]+)\/(.+)$/.exec(pathname);
      if (!m) return Response.json({}, { status: 404 });
      const [, matterId, rest] = m;
      if (rest === 'documents') return method === 'POST' ? handleUploadDocument(request, env, matterId, deps) : handleListDocuments(request, env, matterId, deps);
      const doc = /^documents\/([^/]+)\/(text|file)$/.exec(rest);
      if (doc) return doc[2] === 'text' ? handleDocumentText(request, env, matterId, doc[1], deps) : handleDocumentFile(request, env, matterId, doc[1], deps);
      if (rest === 'analysis-reports') return method === 'POST' ? handleSaveAnalysisReport(request, env, matterId, deps) : handleListAnalysisReports(request, env, matterId, deps);
      if (rest === 'analysis-sync') return Response.json({ inserted: 0, duplicates: 0, conflicts: 0 });
      return Response.json({}, { status: 404 });
    });
  };
  return { t, files, reports, apiFor, fetcher };
}

function memoryStorage(): SyncStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, get: k => data.get(k) ?? null, set: (k, v) => { data.set(k, v); }, remove: k => { data.delete(k); } };
}

/** A browser signed in as `uid`. Saves run one after another, as the durable queue runs them. */
function browser(backend: ReturnType<typeof fakeBackend>, uid: string) {
  const storage = memoryStorage();
  const apiFetch = backend.apiFor(uid);
  let chain: Promise<unknown> = Promise.resolve();
  const queue = (fn: () => Promise<unknown>) => { chain = chain.then(fn); };
  const deps: AccountCabinetDeps = {
    uid: () => uid,
    apiFetch,
    storage,
    attach: input => queue(() => attachOriginalDocument(input, { apiFetch, storage })),
    sync: input => queue(async () => {
      const prepared = prepareAnalysisSync(input);
      if (prepared.status !== 'ready') return;
      const { analysisId, documentId } = prepared.payload;
      await sendReportSync({ analysisId, mode: input.mode, documentId, report: input.report }, { apiFetch, storage });
    }),
  };
  return { storage, apiFetch, deps, settled: () => chain };
}

/** Browser A's cabinet: one analysed PDF (Quick Review and Deep Scan) and one text note not analysed yet. */
function analysedCabinet(): { files: CabinetFile[]; deepReports: Record<string, unknown> } {
  return {
    files: [
      {
        id: 'upload-1', name: 'CAS letter.pdf', size: PDF.length, mimeType: 'application/pdf', category: 'CAS Correspondence',
        uploadedAt: '2026-12-15T10:00:00Z', content: PDF_TEXT, originalContent: PDF.toString('base64'),
        analysisStatus: 'completed', analysisReport: BASIC,
      },
      {
        id: 'upload-2', name: 'visit note.txt', size: NOTE_TEXT.length, mimeType: 'text/plain', category: 'CAS Correspondence',
        uploadedAt: '2026-12-15T10:05:00Z', content: NOTE_TEXT, analysisStatus: 'pending',
      },
      {
        id: 'preloaded-sample', name: 'sample.txt', size: 5, mimeType: 'text/plain', category: 'Court Filings',
        uploadedAt: '2026-12-01T00:00:00Z', content: 'Sample', analysisStatus: 'completed',
      },
    ],
    deepReports: { 'upload-1': DEEP },
  };
}

describe('documents follow the signed-in account across browsers', () => {
  it('moves browser A\'s documents to the account once, then a fresh browser B for the same account shows them with their reports', async () => {
    const backend = fakeBackend();
    const a = browser(backend, 'parentA');
    const cabinetA = analysedCabinet();

    const first = await runAccountCabinetSync(a.deps, cabinetA, () => { throw new Error('nothing should load into A'); });
    await a.settled();
    expect(first).toMatchObject({ status: 'done', added: 0, moving: 2 });
    expect(backend.t.navigator_matters).toHaveLength(1); // one case created, not one per document
    expect(backend.t.navigator_case_documents.map(d => d.filename).sort()).toEqual(['CAS letter.pdf', 'visit note.txt']);
    expect(backend.reports.size).toBe(2); // Quick Review and Deep Scan for the PDF

    // A second visit in browser A moves nothing again and loads nothing it already has.
    const again = await runAccountCabinetSync(a.deps, cabinetA, () => { throw new Error('nothing should load into A'); });
    await a.settled();
    expect(again).toMatchObject({ added: 0, moving: 0 });
    expect(backend.t.navigator_case_documents).toHaveLength(2);

    // Browser B: same Google account, empty storage (a new device or an incognito window).
    const b = browser(backend, 'parentA');
    let cabinetB: CabinetFile[] = [];
    let deepB: Record<string, unknown> = {};
    const result = await runAccountCabinetSync(b.deps, { files: [], deepReports: {} }, docs => {
      cabinetB = mergeLoaded(cabinetB, docs);
      docs.forEach(d => { if (d.deepReport) deepB[d.file.id] = d.deepReport; });
    });
    expect(result).toMatchObject({ status: 'done', added: 2, moving: 0, unreadable: 0 });
    const pdf = cabinetB.find(f => f.name === 'CAS letter.pdf')!;
    const note = cabinetB.find(f => f.name === 'visit note.txt')!;
    expect(pdf).toMatchObject({ mimeType: 'application/pdf', content: PDF_TEXT, analysisStatus: 'completed', analysisReport: BASIC });
    expect(deepB[pdf.id]).toEqual(DEEP);
    expect(note).toMatchObject({ content: NOTE_TEXT, analysisStatus: 'pending', category: 'CAS Correspondence' });
    expect(cabinetB.some(f => f.id.startsWith('preloaded-'))).toBe(false);
    await b.settled();
    expect(backend.t.navigator_case_documents).toHaveLength(2); // B wrote nothing back

    // Opening B again does not add the same documents twice.
    const twice = await runAccountCabinetSync(b.deps, { files: cabinetB, deepReports: deepB }, () => { throw new Error('already loaded'); });
    expect(twice).toMatchObject({ added: 0, moving: 0 });
  });

  it('a document analysed on B after it came from the account saves its text and report for A to load', async () => {
    const backend = fakeBackend();
    const a = browser(backend, 'parentA');
    const { files } = analysedCabinet();
    await runAccountCabinetSync(a.deps, { files: [files[1]], deepReports: {} }, () => undefined);
    await a.settled();
    // A PDF first saved without its text (as at upload time) gets the text when the analysis is saved.
    await attachOriginalDocument({ filename: 'CAS letter.pdf', mimeType: 'application/pdf', originalContent: PDF.toString('base64'), extractedText: '' }, { apiFetch: a.apiFetch, storage: a.storage });
    await attachOriginalDocument({ filename: 'CAS letter.pdf', mimeType: 'application/pdf', originalContent: PDF.toString('base64'), extractedText: PDF_TEXT }, { apiFetch: a.apiFetch, storage: a.storage });
    const row = backend.t.navigator_case_documents.find(d => d.filename === 'CAS letter.pdf');
    expect(row.point_key).toBe(documentKeyFor(PDF_TEXT));

    const b = browser(backend, 'parentA');
    let cabinetB: CabinetFile[] = [];
    await runAccountCabinetSync(b.deps, { files: [], deepReports: {} }, docs => { cabinetB = mergeLoaded(cabinetB, docs); });
    expect(cabinetB.find(f => f.name === 'CAS letter.pdf')?.content).toBe(PDF_TEXT);
  });

  it('a PDF saved before it was analysed comes back as the original file so the new device can analyse it', async () => {
    const backend = fakeBackend();
    const a = browser(backend, 'parentA');
    await attachOriginalDocument({ filename: 'court form.pdf', mimeType: 'application/pdf', originalContent: PDF.toString('base64'), extractedText: '' }, { apiFetch: a.apiFetch, storage: a.storage });
    const b = browser(backend, 'parentA');
    let cabinetB: CabinetFile[] = [];
    await runAccountCabinetSync(b.deps, { files: [], deepReports: {} }, docs => { cabinetB = mergeLoaded(cabinetB, docs); });
    expect(cabinetB).toHaveLength(1);
    expect(cabinetB[0]).toMatchObject({ name: 'court form.pdf', analysisStatus: 'pending', content: PDF.toString('base64') });
  });

  it('another Google account on the same server sees none of it, and its own empty account gets no case created', async () => {
    const backend = fakeBackend();
    const a = browser(backend, 'parentA');
    await runAccountCabinetSync(a.deps, analysedCabinet(), () => undefined);
    await a.settled();
    const matterId = backend.t.navigator_matters[0].id;
    const docId = backend.t.navigator_case_documents[0].id;

    const c = browser(backend, 'parentB');
    const loaded: unknown[] = [];
    const result = await runAccountCabinetSync(c.deps, { files: [], deepReports: {} }, docs => loaded.push(...docs));
    expect(result).toMatchObject({ added: 0, moving: 0 });
    expect(loaded).toEqual([]);
    expect(backend.t.navigator_matters).toHaveLength(1);
    // Even a hand-made request for A's case is refused.
    expect((await c.apiFetch(`/api/workspace/cases/${matterId}/documents`)).status).toBe(404);
    expect((await c.apiFetch(`/api/workspace/cases/${matterId}/documents/${docId}/text`)).status).toBe(404);
    expect((await c.apiFetch(`/api/workspace/cases/${matterId}/documents/${docId}/file`)).status).toBe(404);
  });

  it('does not move anything when the account cannot be read, and tries again next visit', async () => {
    const storage = memoryStorage();
    const attach = vi.fn();
    const deps: AccountCabinetDeps = {
      uid: () => 'parentA', storage, attach, sync: vi.fn(),
      apiFetch: async () => Response.json({ code: 'CASE_REQUEST_FAILED' }, { status: 503 }),
    };
    const result = await runAccountCabinetSync(deps, analysedCabinet(), () => undefined);
    expect(result.status).toBe('failed');
    expect(attach).not.toHaveBeenCalled();
    expect(storage.data.has(`${MOVED_KEY_PREFIX}parentA`)).toBe(false);
  });

  it('stops if the signed-in account changes while the account is being read', async () => {
    const backend = fakeBackend();
    const a = browser(backend, 'parentA');
    await runAccountCabinetSync(a.deps, analysedCabinet(), () => undefined);
    await a.settled();
    let who = 'parentA';
    const b = browser(backend, 'parentA');
    const loaded: unknown[] = [];
    const deps: AccountCabinetDeps = { ...b.deps, uid: () => who, apiFetch: async (u, i) => { const r = await b.apiFetch(u, i); who = 'parentB'; return r; } };
    const result = await runAccountCabinetSync(deps, { files: [], deepReports: {} }, docs => loaded.push(...docs));
    expect(result.status).toBe('idle');
    expect(loaded).toEqual([]);
  });
});

describe('account cabinet helpers', () => {
  it('recognises a local file as the same document by id, by saved name and size, or by its text', () => {
    const doc = { id: 'd1', filename: 'CAS letter.pdf', mimeType: 'application/pdf', sizeBytes: 10, sha256: 'x', hasExtractedText: true, documentKey: documentKeyFor('Same text'), createdAt: 'T' };
    const base: CabinetFile = { id: 'upload-9', name: 'other.pdf', size: 1, mimeType: 'application/pdf', category: 'x', uploadedAt: 'T', content: 'Different', analysisStatus: 'pending' };
    expect(matchesAccountDocument({ ...base, id: 'account-d1' }, doc)).toBe(true);
    expect(matchesAccountDocument({ ...base, name: 'CAS letter.pdf', size: 10 }, doc)).toBe(true);
    expect(matchesAccountDocument({ ...base, content: 'Same text' }, doc)).toBe(true);
    expect(matchesAccountDocument(base, doc)).toBe(false);
  });

  it('compares names the way the server stores them', () => {
    expect(serverFilename('../a:b?.pdf')).toBe('..ab.pdf');
  });

  it('files a loaded document in the same folder the analyzer would', () => {
    expect(categoryForName('Court affidavit.pdf')).toBe('Court Filings');
    expect(categoryForName('school report.pdf')).toBe('CAS Correspondence');
    expect(categoryForName('photo.jpg')).toBe('Evidence & Loggers');
  });

  it('never plans to move sample documents, documents from the account, or a file already handed over', () => {
    const storage = memoryStorage();
    const { files, deepReports } = analysedCabinet();
    const withAccount = [...files, { ...files[1], id: 'account-x', accountDocumentId: 'x' }];
    const plan = planMove('parentA', storage, withAccount, deepReports, []);
    expect(plan.map(p => p.fileId)).toEqual(['upload-1', 'upload-2']);
    expect(plan[0].job.basic?.text).toBe(PDF_TEXT);
    expect(plan[0].job.deep?.report).toEqual(DEEP);
    expect(plan[1].job.basic).toBeUndefined();
    storage.set(`${MOVED_KEY_PREFIX}parentA`, JSON.stringify(['upload-1']));
    expect(planMove('parentA', storage, withAccount, deepReports, []).map(p => p.fileId)).toEqual(['upload-2']);
    // Another account's record on the same browser does not count.
    expect(planMove('parentB', storage, withAccount, deepReports, []).map(p => p.fileId)).toEqual(['upload-1', 'upload-2']);
  });

  it('a read of the account never writes: no case is created and nothing is posted', async () => {
    const calls: string[] = [];
    const apiFetch = async (url: string, init?: RequestInit) => { calls.push(`${init?.method ?? 'GET'} ${url}`); return Response.json({ items: [] }); };
    expect(await loadAccountDocuments(apiFetch, memoryStorage(), [])).toEqual({ status: 'no-case' });
    expect(calls).toEqual(['GET /api/review-matters']);
  });
});
