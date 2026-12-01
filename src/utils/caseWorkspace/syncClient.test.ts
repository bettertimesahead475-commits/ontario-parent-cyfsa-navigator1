import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { documentKeyFor, flushSyncQueue, looksLikeRawFile, SELECTED_CASE_KEY, SYNC_QUEUE_KEY, syncCompletedAnalysis, type SyncStorage } from './syncClient';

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

describe('analyzer to workspace sync (browser, offline)', () => {
  it('sends the completed analysis to the selected case and remembers the selection', async () => {
    const api = stubApi({ cases: [{ id: 'case-1' }] });
    const storage = memoryStorage();
    const out = await syncCompletedAnalysis({ mode: 'basic', report, text: affidavit }, { apiFetch: api.apiFetch, storage });
    expect(out).toMatchObject({ status: 'synced', caseId: 'case-1', alreadySynced: false });
    const sync = api.calls.find(c => c.url.endsWith('/analysis-sync'))!;
    expect(sync.url).toBe('/api/workspace/cases/case-1/analysis-sync');
    expect(sync.body.mode).toBe('basic');
    expect(sync.body.items.length).toBeGreaterThan(0);
    expect(sync.body.documentId).toBe(documentKeyFor(affidavit));
    expect(storage.data[SELECTED_CASE_KEY]).toBe('case-1');
  });

  it('creates a case when the parent has none, without asking for any identifier', async () => {
    const api = stubApi({ cases: [], createId: 'new-case' });
    const out = await syncCompletedAnalysis({ mode: 'deep', report, text: affidavit }, { apiFetch: api.apiFetch, storage: memoryStorage() });
    expect(out).toMatchObject({ status: 'synced', caseId: 'new-case' });
    const create = api.calls.find(c => c.url === '/api/workspace/cases')!;
    expect(create.body).toEqual({ title: 'My case' });
  });

  it('skips when there is no extracted text, and never analyses raw file data', async () => {
    const api = stubApi({ cases: [{ id: 'c' }] });
    expect(await syncCompletedAnalysis({ mode: 'basic', report, text: '' }, { apiFetch: api.apiFetch, storage: memoryStorage() }))
      .toEqual({ status: 'skipped', reason: 'no-extracted-text' });
    const raw = 'JVBERi0xLjQKJcfsj' + 'A'.repeat(200);
    expect(looksLikeRawFile(raw)).toBe(true);
    expect(await syncCompletedAnalysis({ mode: 'basic', report, text: raw }, { apiFetch: api.apiFetch, storage: memoryStorage() }))
      .toEqual({ status: 'skipped', reason: 'text-not-extracted' });
    expect(api.apiFetch).not.toHaveBeenCalled();
  });

  it('queues a failed sync and retries it before the next one, in order', async () => {
    const api = stubApi({ cases: [{ id: 'case-1' }], syncStatuses: [503] });
    const storage = memoryStorage();
    const first = await syncCompletedAnalysis({ mode: 'basic', report, text: affidavit }, { apiFetch: api.apiFetch, storage });
    expect(first).toEqual({ status: 'queued', reason: 'sync-503' });
    expect(JSON.parse(storage.data[SYNC_QUEUE_KEY])).toHaveLength(1);

    const second = await syncCompletedAnalysis({ mode: 'deep', report, text: affidavit }, { apiFetch: api.apiFetch, storage });
    expect(second.status).toBe('synced');
    const syncUrls = api.calls.filter(c => c.url.endsWith('/analysis-sync')).map(c => c.body.mode);
    expect(syncUrls).toEqual(['basic', 'basic', 'deep']);
    expect(storage.data[SYNC_QUEUE_KEY]).toBeUndefined();
  });

  it('reselects a valid case when the stored one belongs to another account', async () => {
    const api = stubApi({ cases: [{ id: 'mine' }], syncStatuses: [404] });
    const storage = memoryStorage({ [SELECTED_CASE_KEY]: 'someone-elses' });
    const out = await syncCompletedAnalysis({ mode: 'basic', report, text: affidavit }, { apiFetch: api.apiFetch, storage });
    expect(out).toMatchObject({ status: 'synced', caseId: 'mine' });
    expect(storage.data[SELECTED_CASE_KEY]).toBe('mine');
  });

  it('never throws, even when storage itself fails', async () => {
    const api = stubApi({ cases: [{ id: 'c' }] });
    const broken: SyncStorage = { get: () => { throw new Error('blocked'); }, set: () => { throw new Error('blocked'); }, remove: () => { throw new Error('blocked'); } };
    await expect(syncCompletedAnalysis({ mode: 'basic', report, text: affidavit }, { apiFetch: api.apiFetch, storage: broken })).resolves.toBeDefined();
  });

  it('flushes an empty queue without any network call', async () => {
    const api = stubApi();
    expect(await flushSyncQueue({ apiFetch: api.apiFetch, storage: memoryStorage() })).toBe(0);
    expect(api.apiFetch).not.toHaveBeenCalled();
  });

  it('gives the same document key for the same extracted text', () => {
    expect(documentKeyFor(affidavit)).toBe(documentKeyFor(affidavit + ''));
    expect(documentKeyFor(affidavit)).not.toBe(documentKeyFor(affidavit + ' changed'));
  });
});
