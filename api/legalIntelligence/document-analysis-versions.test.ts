import { describe, expect, it } from 'vitest';
import { saveDocumentAnalysisVersion, type VersionRest } from '../../functions/api/_document-analysis-versions';

const ACCOUNT = '55555555-5555-4555-8555-555555555555';
const DOC = '66666666-6666-4666-8666-666666666666';

/** In-memory table honouring the migration's unique constraints. Records every call so tests can assert no writes. */
function fakeStore(seed: Array<{ id: string; request_id: string; version_no: number; document_id: string; account_id: string }> = []) {
  const rows = [...seed];
  const writes: string[] = [];
  const rest: VersionRest = async (method, path, body) => {
    if (method === 'GET') {
      const reqMatch = path.match(/request_id=eq\.([^&]+)/);
      if (reqMatch) return rows.filter((r) => r.request_id === decodeURIComponent(reqMatch[1])).map((r) => ({ id: r.id, version_no: r.version_no }));
      const docMatch = path.match(/document_id=eq\.([^&]+)/);
      const doc = docMatch ? docMatch[1] : '';
      const matching = rows.filter((r) => r.document_id === doc).sort((a, b) => b.version_no - a.version_no);
      return matching.slice(0, 1).map((r) => ({ version_no: r.version_no }));
    }
    writes.push(`${method} ${path}`);
    const [item] = body as Array<{ request_id: string; version_no: number; document_id: string; account_id: string }>;
    if (rows.some((r) => r.document_id === item.document_id && r.version_no === item.version_no)) throw new Error('duplicate key');
    const id = `ver-${rows.length + 1}`;
    rows.push({ id, request_id: item.request_id, version_no: item.version_no, document_id: item.document_id, account_id: item.account_id });
    return [{ id, version_no: item.version_no }];
  };
  return { rest, rows, writes };
}

const input = (over: Partial<{ requestId: string }> = {}) => ({ accountId: ACCOUNT, documentId: DOC, requestId: 'req-reanalysis-0001', report: { summary: 'x' }, ...over });

describe('document analysis versions are append-only and idempotent per request', () => {
  it('the first reanalysis is version 1', async () => {
    const store = fakeStore();
    const out = await saveDocumentAnalysisVersion(store.rest, input());
    expect(out).toEqual({ versionId: 'ver-1', versionNo: 1, created: true });
    expect(store.writes).toHaveLength(1);
  });

  it('the next reanalysis of the same document is version 2 and leaves version 1 untouched', async () => {
    const store = fakeStore([{ id: 'ver-old', request_id: 'req-old-0001', version_no: 1, document_id: DOC, account_id: ACCOUNT }]);
    const before = JSON.stringify(store.rows);
    const out = await saveDocumentAnalysisVersion(store.rest, input({ requestId: 'req-new-0002' }));
    expect(out.versionNo).toBe(2);
    expect(store.rows.find((r) => r.id === 'ver-old')).toEqual(JSON.parse(before)[0]);
    expect(store.writes.every((w) => w.startsWith('POST'))).toBe(true);
  });

  it('a retried request returns the saved version and writes nothing again', async () => {
    const store = fakeStore();
    const first = await saveDocumentAnalysisVersion(store.rest, input());
    const retry = await saveDocumentAnalysisVersion(store.rest, input());
    expect(retry).toEqual({ versionId: first.versionId, versionNo: 1, created: false });
    expect(store.writes).toHaveLength(1);
  });

  it('a version number that another writer already took fails rather than overwriting', async () => {
    // Simulate a concurrent writer: the read sees no versions, but the insert finds version 1 already there.
    const store = fakeStore([{ id: 'ver-race', request_id: 'req-race-0001', version_no: 1, document_id: DOC, account_id: ACCOUNT }]);
    const blind: VersionRest = async (method, path, body) => (method === 'GET' && path.includes('request_id=')
      ? []
      : method === 'GET' ? [] : store.rest(method, path, body));
    await expect(saveDocumentAnalysisVersion(blind, input({ requestId: 'req-race-0002' }))).rejects.toThrow('duplicate key');
    expect(store.rows).toHaveLength(1);
  });

  it('a store that cannot answer fails closed', async () => {
    const down: VersionRest = async () => ({ message: 'unavailable' });
    await expect(saveDocumentAnalysisVersion(down, input())).rejects.toThrow('VERSION_STORE_UNAVAILABLE');
  });
});
