import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { documentKeyFor, looksLikeRawFile, prepareAnalysisSync, SELECTED_CASE_KEY, sendAnalysisSync, type SyncStorage } from './syncClient';

const fixture = resolve(__dirname, '..', '..', '..', 'eval', 'parent-report-fixture');
const affidavit = readFileSync(resolve(fixture, 'synthetic-affidavit.md'), 'utf8');
const report = JSON.parse(readFileSync(resolve(fixture, 'raw-analysis.json'), 'utf8'));

function memoryStorage(initial: Record<string, string> = {}): SyncStorage & { data: Record<string, string> } {
  const data = { ...initial };
  return { data, get: k => (k in data ? data[k] : null), set: (k, v) => { data[k] = v; }, remove: k => { delete data[k]; } };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** Stub server: a case list, a sync that echoes counts, and an optional sequence of failures. */
function stubApi(options: { cases?: { id: string }[]; syncStatuses?: number[]; createId?: string } = {}) {
  const statuses = [...(options.syncStatuses ?? [])];
  const calls: { url: string; method: string; body?: any }[] = [];
  const apiFetch = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, method, body });
    if (url === '/api/review-matters') return json({ items: (options.cases ?? []).map(c => ({ id: c.id, title: 'Case' })), next: null });
    if (url === '/api/workspace/cases' && method === 'POST') return json({ matter: { id: options.createId ?? 'created-case', title: body.title } }, 201);
    if (url.endsWith('/analysis-sync')) {
      const status = statuses.length ? statuses.shift()! : 200;
      if (status !== 200) return json({ code: 'X' }, status);
      return json({ alreadySynced: false, inserted: body.items.length, duplicates: 0, conflicts: 0 });
    }
    return json({}, 404);
  }) as unknown as (url: string, init?: RequestInit) => Promise<Response>;
  return { apiFetch, calls };
}

describe('analyzer to workspace sync: preparing a payload', () => {
  it('builds the same payload for the same completed analysis', () => {
    const a = prepareAnalysisSync({ mode: 'basic', report, text: affidavit });
    const b = prepareAnalysisSync({ mode: 'basic', report, text: affidavit });
    expect(a.status).toBe('ready');
    expect(a).toEqual(b);
    if (a.status === 'ready') {
      expect(a.payload.documentId).toBe(documentKeyFor(affidavit));
      expect(a.payload.items.length).toBeGreaterThan(0);
    }
  });

  it('skips when there is no extracted text, and never analyses raw file data', () => {
    expect(prepareAnalysisSync({ mode: 'basic', report, text: '' })).toEqual({ status: 'skipped', reason: 'no-extracted-text' });
    const raw = 'JVBERi0xLjQKJcfsj' + 'A'.repeat(200);
    expect(looksLikeRawFile(raw)).toBe(true);
    expect(prepareAnalysisSync({ mode: 'basic', report, text: raw })).toEqual({ status: 'skipped', reason: 'text-not-extracted' });
  });

  it('gives the same document key for the same extracted text', () => {
    expect(documentKeyFor(affidavit)).toBe(documentKeyFor(affidavit + ''));
    expect(documentKeyFor(affidavit)).not.toBe(documentKeyFor(affidavit + ' changed'));
  });
});

describe('analyzer to workspace sync: sending a payload', () => {
  function payload() {
    const prepared = prepareAnalysisSync({ mode: 'basic', report, text: affidavit });
    if (prepared.status !== 'ready') throw new Error('fixture not ready');
    return prepared.payload;
  }

  it('sends it to the selected case and remembers the selection', async () => {
    const api = stubApi({ cases: [{ id: 'case-1' }] });
    const storage = memoryStorage();
    const out = await sendAnalysisSync(payload(), { apiFetch: api.apiFetch, storage });
    expect(out).toMatchObject({ status: 'synced', caseId: 'case-1', alreadySynced: false });
    const sync = api.calls.find(c => c.url.endsWith('/analysis-sync'))!;
    expect(sync.url).toBe('/api/workspace/cases/case-1/analysis-sync');
    expect(sync.body.analysisId).toBe(payload().analysisId);
    expect(storage.data[SELECTED_CASE_KEY]).toBe('case-1');
  });

  it('creates a case when the parent has none, without asking for any identifier', async () => {
    const api = stubApi({ cases: [], createId: 'new-case' });
    const out = await sendAnalysisSync(payload(), { apiFetch: api.apiFetch, storage: memoryStorage() });
    expect(out).toMatchObject({ status: 'synced', caseId: 'new-case' });
    expect(api.calls.find(c => c.url === '/api/workspace/cases')!.body).toEqual({ title: 'My case' });
  });

  it('reports a server refusal or outage as failed with its status, so the queue can keep it', async () => {
    const api = stubApi({ cases: [{ id: 'case-1' }], syncStatuses: [503] });
    expect(await sendAnalysisSync(payload(), { apiFetch: api.apiFetch, storage: memoryStorage() })).toEqual({ status: 'failed', reason: 'http-503' });
  });

  it('reselects a valid case when the stored one belongs to another account', async () => {
    const api = stubApi({ cases: [{ id: 'mine' }], syncStatuses: [404] });
    const storage = memoryStorage({ [SELECTED_CASE_KEY]: 'someone-elses' });
    const out = await sendAnalysisSync(payload(), { apiFetch: api.apiFetch, storage });
    expect(out).toMatchObject({ status: 'synced', caseId: 'mine' });
    expect(storage.data[SELECTED_CASE_KEY]).toBe('mine');
  });

  it('reports a dropped connection as a network failure, and never throws', async () => {
    const apiFetch = vi.fn(async (url: string) => {
      if (url === '/api/review-matters') return json({ items: [{ id: 'c' }] });
      throw new TypeError('connection lost');
    }) as unknown as (url: string, init?: RequestInit) => Promise<Response>;
    expect(await sendAnalysisSync(payload(), { apiFetch, storage: memoryStorage() })).toEqual({ status: 'failed', reason: 'network' });
  });

  it('still sends when storage itself is blocked, because the selection is only a convenience', async () => {
    const api = stubApi({ cases: [{ id: 'c' }] });
    const broken: SyncStorage = { get: () => { throw new Error('blocked'); }, set: () => { throw new Error('blocked'); }, remove: () => { throw new Error('blocked'); } };
    expect(await sendAnalysisSync(payload(), { apiFetch: api.apiFetch, storage: broken })).toMatchObject({ status: 'synced', caseId: 'c' });
  });

  it('does not write any localStorage queue of its own', async () => {
    const api = stubApi({ cases: [{ id: 'case-1' }], syncStatuses: [503] });
    const storage = memoryStorage();
    await sendAnalysisSync(payload(), { apiFetch: api.apiFetch, storage });
    expect(Object.keys(storage.data)).not.toContain('OPA_CASE_SYNC_QUEUE');
  });
});
