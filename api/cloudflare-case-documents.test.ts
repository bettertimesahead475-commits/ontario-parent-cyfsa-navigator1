import { describe, expect, it, vi } from 'vitest';
import { handleDeleteDocument, handleDocumentFile, handleDocumentText, handleListDocuments, handleUploadDocument, pointDocumentKey, type ObjectStore } from '../functions/api/_case-documents';
import { readFileSync } from 'node:fs';
import { documentKeyFor } from '../src/utils/caseWorkspace/syncClient';

// Offline doubles: an in-memory private object store and a PostgREST subset for the case document table.
// This proves request shapes, ownership, type checks and the delete ordering. It does not prove the
// storage bucket policy, RLS or the SQL; those need a disposable Supabase/PostgreSQL run before approval.
const env = { FIREBASE_PROJECT_ID: 'fixture', STAGING_SUPABASE_URL: 'https://fixture.supabase.co', STAGING_SUPABASE_SERVICE_ROLE_KEY: 'synthetic' };
const MATTER = '11111111-1111-4111-8111-111111111111';
const PDF = Buffer.from('%PDF-1.4\nsynthetic affidavit\n%%EOF');
const TEXT = Buffer.from('Synthetic note. Nothing real.');
const b64 = (b: Buffer) => b.toString('base64');

function memoryStore(options: { failRemove?: boolean; failPut?: boolean } = {}) {
  const objects = new Map<string, Uint8Array>();
  const store: ObjectStore = {
    put: vi.fn(async (key, bytes) => {
      if (options.failPut) throw new Error('put failed');
      if (objects.has(key)) throw new Error('exists');
      objects.set(key, bytes);
    }),
    get: vi.fn(async key => (objects.has(key) ? new Response(objects.get(key)) : null)),
    remove: vi.fn(async keys => {
      if (options.failRemove) throw new Error('remove failed');
      keys.forEach(k => objects.delete(k));
    }),
    list: vi.fn(async (prefix: string) => [...objects.keys()].filter(k => k.startsWith(prefix)).map(k => k.slice(prefix.length))),
  };
  return { store, objects };
}

function fakeDb(seed: { accountId?: string } = {}) {
  const accountId = seed.accountId ?? 'acc-1';
  const tables: Record<string, any[]> = {
    accounts: [{ id: accountId, firebase_uid: 'parentA', status: 'active', primary_role: 'parent' }],
    navigator_matter_members: [{ matter_id: MATTER, account_id: accountId, role: 'OWNER' }],
    navigator_case_documents: [],
    navigator_case_items: [],
    navigator_case_analysis_syncs: [],
  };
  let seq = 0;
  const id = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
  const fetcher = vi.fn(async (input: any, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.pathname.replace('/rest/v1/', '');
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const table = path.split('?')[0];
    const filters = [...url.searchParams.entries()].filter(([k]) => k !== 'select' && k !== 'order' && k !== 'limit');
    const match = (row: any) => filters.every(([k, v]) => {
      if (v === 'is.null') return row[k] === null || row[k] === undefined;
      if (v.startsWith('eq.')) return String(row[k]) === decodeURIComponent(v.slice(3));
      return true;
    });
    if (table === 'accounts') {
      if (method === 'POST') {
        const row = body[0];
        if (!tables.accounts.some(x => x.firebase_uid === row.firebase_uid)) tables.accounts.push({ id: id(), status: 'active', ...row });
        return new Response(null, { status: 201 });
      }
      return Response.json(tables.accounts.filter(match).map(a => ({ id: a.id, status: a.status, primary_role: a.primary_role })));
    }
    if (table === 'navigator_matter_members') return Response.json(tables.navigator_matter_members.filter(match));
    if (table === 'navigator_case_documents') {
      if (method === 'POST') {
        const row = { id: id(), created_at: 'T', deleted_at: null, text_storage_path: null, ...body };
        const live = (r: any) => !r.deleted_at;
        if (tables.navigator_case_documents.some(r => live(r) && r.matter_id === row.matter_id && r.sha256 === row.sha256)) return Response.json({}, { status: 409 });
        tables.navigator_case_documents.push(row);
        return Response.json([row]);
      }
      if (method === 'PATCH') {
        const rows = tables.navigator_case_documents.filter(match);
        rows.forEach(r => Object.assign(r, body));
        return Response.json(rows);
      }
      return Response.json(tables.navigator_case_documents.filter(match));
    }
    if (table === 'navigator_case_items' || table === 'navigator_case_analysis_syncs') {
      const list = tables[table];
      if (method === 'POST') { (Array.isArray(body) ? body : [body]).forEach(r => list.push({ id: id(), ...r })); return Response.json([]); }
      if (method === 'PATCH') {
        const rows = list.filter(match);
        rows.forEach(r => Object.assign(r, body));
        return Response.json(rows);
      }
      if (method === 'DELETE') {
        for (const row of list.filter(match)) list.splice(list.indexOf(row), 1);
        return new Response(null, { status: 204 });
      }
      return Response.json(list.filter(match));
    }
    return Response.json([]);
  }) as unknown as typeof fetch;
  return { tables, fetcher };
}

const verified = (uid = 'parentA') => async () => ({ status: 'verified' as const, uid, email: null, emailVerified: true });
const json = (method: string, body?: unknown) => new Request('https://preview.test/x', { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
const upload = (db: ReturnType<typeof fakeDb>, s: ReturnType<typeof memoryStore>, body: any, uid = 'parentA') =>
  handleUploadDocument(json('POST', body), env, MATTER, { fetcher: db.fetcher, authenticate: verified(uid), store: s.store });

describe('case document storage (offline)', () => {
  it('keeps a valid PDF privately, returns no storage path, and writes under account, case and hash only', async () => {
    const db = fakeDb(); const s = memoryStore();
    const res = await upload(db, s, { filename: 'affidavit.pdf', mimeType: 'application/pdf', contentBase64: b64(PDF) });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.document).toMatchObject({ filename: 'affidavit.pdf', mimeType: 'application/pdf', sizeBytes: PDF.length });
    expect(JSON.stringify(body)).not.toContain('storage');
    const row = db.tables.navigator_case_documents[0];
    expect(row.storage_path).toBe(`acc-1/${MATTER}/${row.sha256}.bin`);
    expect([...s.objects.keys()]).toEqual([row.storage_path]);
  });

  it('stores identical content in the same case only once', async () => {
    const db = fakeDb(); const s = memoryStore();
    await upload(db, s, { filename: 'a.pdf', mimeType: 'application/pdf', contentBase64: b64(PDF) });
    const again = await (await upload(db, s, { filename: 'copy.pdf', mimeType: 'application/pdf', contentBase64: b64(PDF) })).json();
    expect(again.duplicate).toBe(true);
    expect(s.objects.size).toBe(1);
    expect(db.tables.navigator_case_documents).toHaveLength(1);
  });

  it('never lets a file name choose the storage location', async () => {
    const db = fakeDb(); const s = memoryStore();
    await upload(db, s, { filename: '../../other-account/evil.pdf', mimeType: 'application/pdf', contentBase64: b64(PDF) });
    const row = db.tables.navigator_case_documents[0];
    expect(row.filename).not.toContain('/');
    expect(row.storage_path.startsWith(`acc-1/${MATTER}/`)).toBe(true);
    expect(row.storage_path).not.toContain('evil');
  });

  it('checks the bytes, not only the declared type', async () => {
    const db = fakeDb(); const s = memoryStore();
    const res = await upload(db, s, { filename: 'fake.pdf', mimeType: 'application/pdf', contentBase64: b64(TEXT) });
    expect(res.status).toBe(415);
    expect(s.objects.size).toBe(0);
  });

  it('refuses unsupported types, oversize files and malformed data before any write', async () => {
    const db = fakeDb(); const s = memoryStore();
    expect((await upload(db, s, { filename: 'x.png', mimeType: 'image/png', contentBase64: b64(PDF) })).status).toBe(415);
    expect((await upload(db, s, { filename: 'x.pdf', mimeType: 'application/pdf', contentBase64: 'A'.repeat(21 * 1024 * 1024) })).status).toBe(413);
    expect((await upload(db, s, { filename: 'x.pdf', mimeType: 'application/pdf', contentBase64: '!!!' })).status).toBe(400);
    expect(s.store.put).not.toHaveBeenCalled();
    expect(s.objects.size).toBe(0);
  });

  it('keeps extracted text with the original and removes both on delete', async () => {
    const db = fakeDb(); const s = memoryStore();
    await upload(db, s, { filename: 'a.pdf', mimeType: 'application/pdf', contentBase64: b64(PDF), extractedText: 'Page 1 text' });
    expect(s.objects.size).toBe(2);
    const docId = db.tables.navigator_case_documents[0].id;
    expect((await handleDeleteDocument(json('DELETE'), env, MATTER, docId, { fetcher: db.fetcher, authenticate: verified(), store: s.store })).status).toBe(200);
    expect(s.objects.size).toBe(0);
  });

  it('lists only live documents, without storage paths', async () => {
    const db = fakeDb(); const s = memoryStore();
    await upload(db, s, { filename: 'a.pdf', mimeType: 'application/pdf', contentBase64: b64(PDF) });
    const listed = await (await handleListDocuments(json('GET'), env, MATTER, { fetcher: db.fetcher, authenticate: verified() })).json();
    expect(listed.items).toHaveLength(1);
    expect(JSON.stringify(listed)).not.toContain('storage_path');
    expect(JSON.stringify(listed)).not.toContain('acc-1/');
  });

  it('serves the original only to its owner; another account gets the same not-found as a missing file', async () => {
    const db = fakeDb(); const s = memoryStore();
    await upload(db, s, { filename: 'a.pdf', mimeType: 'application/pdf', contentBase64: b64(PDF) });
    const docId = db.tables.navigator_case_documents[0].id;
    const owner = await handleDocumentFile(json('GET'), env, MATTER, docId, { fetcher: db.fetcher, authenticate: verified('parentA'), store: s.store });
    expect(owner.status).toBe(200);
    expect(owner.headers.get('Content-Disposition')).toContain('attachment');
    expect(owner.headers.get('X-Content-Type-Options')).toBe('nosniff');
    const other = await handleDocumentFile(json('GET'), env, MATTER, docId, { fetcher: db.fetcher, authenticate: verified('parentB'), store: s.store });
    expect(other.status).toBe(404);
    expect(s.store.get).toHaveBeenCalledTimes(1);
  });

  it('delete removes the bytes before marking the record; a failed removal keeps the record, and retry succeeds', async () => {
    const db = fakeDb(); const broken = memoryStore({ failRemove: true });
    await upload(db, broken, { filename: 'a.pdf', mimeType: 'application/pdf', contentBase64: b64(PDF) });
    const docId = db.tables.navigator_case_documents[0].id;
    const failed = await handleDeleteDocument(json('DELETE'), env, MATTER, docId, { fetcher: db.fetcher, authenticate: verified(), store: broken.store });
    expect(failed.status).toBe(503);
    expect(db.tables.navigator_case_documents[0].deleted_at).toBeFalsy();
    const healthy = memoryStore();
    healthy.objects.set(db.tables.navigator_case_documents[0].storage_path, new Uint8Array(PDF));
    const retry = await handleDeleteDocument(json('DELETE'), env, MATTER, docId, { fetcher: db.fetcher, authenticate: verified(), store: healthy.store });
    expect(retry.status).toBe(200);
    expect(db.tables.navigator_case_documents[0].deleted_at).toBeTruthy();
    expect(healthy.objects.size).toBe(0);
  });

  it('allows the same content to be uploaded again after its earlier copy was deleted', async () => {
    const db = fakeDb(); const s = memoryStore();
    await upload(db, s, { filename: 'a.pdf', mimeType: 'application/pdf', contentBase64: b64(PDF) });
    await handleDeleteDocument(json('DELETE'), env, MATTER, db.tables.navigator_case_documents[0].id, { fetcher: db.fetcher, authenticate: verified(), store: s.store });
    const again = await upload(db, s, { filename: 'a.pdf', mimeType: 'application/pdf', contentBase64: b64(PDF) });
    expect(again.status).toBe(201);
    expect((await again.json()).duplicate).toBe(false);
  });

  it('deleting a document also removes the points derived from it and their sync records, but not other documents\' points', async () => {
    const db = fakeDb(); const s = memoryStore();
    await upload(db, s, { filename: 'a.pdf', mimeType: 'application/pdf', contentBase64: b64(PDF) });
    const docId = db.tables.navigator_case_documents[0].id;
    const other = 'other-document-id';
    db.tables.navigator_case_items.push(
      { id: 'i1', matter_id: MATTER, account_id: 'acc-1', document_id: 'doc-x', document_record_id: docId, analysis_id: 'basic-1', title: 'derived' },
      { id: 'i2', matter_id: MATTER, account_id: 'acc-1', document_id: 'doc-x', document_record_id: docId, analysis_id: 'deep-1', title: 'derived' },
      { id: 'i3', matter_id: MATTER, account_id: 'acc-1', document_id: other, document_record_id: null, analysis_id: 'basic-9', title: 'kept' },
    );
    db.tables.navigator_case_analysis_syncs.push(
      { matter_id: MATTER, account_id: 'acc-1', analysis_id: 'basic-1' },
      { matter_id: MATTER, account_id: 'acc-1', analysis_id: 'deep-1' },
      { matter_id: MATTER, account_id: 'acc-1', analysis_id: 'basic-9' },
    );
    const res = await handleDeleteDocument(json('DELETE'), env, MATTER, docId, { fetcher: db.fetcher, authenticate: verified(), store: s.store });
    expect(res.status).toBe(200);
    expect((await res.json()).removedPoints).toBe(2);
    expect(db.tables.navigator_case_items.map((r: any) => r.id)).toEqual(['i3']);
    expect(db.tables.navigator_case_analysis_syncs.map((r: any) => r.analysis_id)).toEqual(['basic-9']);
    expect(db.tables.navigator_case_documents[0].deleted_at).toBeTruthy();
  });

  it('derives the same point key as the browser sync, so deleting a document removes the points the analyzer synced for it', async () => {
    expect(pointDocumentKey('  Page 1 text  ')).toBe(documentKeyFor('Page 1 text'));
    const db = fakeDb(); const s = memoryStore();
    const text = 'Synthetic affidavit paragraph. Nothing real.';
    await upload(db, s, { filename: 'a.pdf', mimeType: 'application/pdf', contentBase64: b64(PDF), extractedText: text });
    const docId = db.tables.navigator_case_documents[0].id;
    const pointKey = documentKeyFor(text);
    db.tables.navigator_case_items.push(
      { id: 'i1', matter_id: MATTER, account_id: 'acc-1', document_id: pointKey, analysis_id: 'basic-1', title: 'derived' },
      { id: 'i2', matter_id: MATTER, account_id: 'acc-1', document_id: 'doc-other', analysis_id: 'basic-9', title: 'kept' },
    );
    db.tables.navigator_case_analysis_syncs.push({ matter_id: MATTER, account_id: 'acc-1', analysis_id: 'basic-1' });
    const res = await handleDeleteDocument(json('DELETE'), env, MATTER, docId, { fetcher: db.fetcher, authenticate: verified(), store: s.store });
    expect((await res.json()).removedPoints).toBe(1);
    expect(db.tables.navigator_case_items.map((r: any) => r.id)).toEqual(['i2']);
    expect(db.tables.navigator_case_analysis_syncs).toHaveLength(0);
  });

  it('removes the original if the extracted-text object cannot be written, so no orphaned bytes remain', async () => {
    const db = fakeDb(); const s = memoryStore();
    const failingText: ObjectStore = { ...s.store, put: vi.fn(async (key, bytes) => {
      if (key.endsWith('.txt')) throw new Error('text put failed');
      s.objects.set(key, bytes);
    }) };
    const res = await handleUploadDocument(json('POST', { filename: 'a.pdf', mimeType: 'application/pdf', contentBase64: b64(PDF), extractedText: 'x' }), env, MATTER,
      { fetcher: db.fetcher, authenticate: verified(), store: failingText });
    expect(res.status).toBe(503);
    expect(s.objects.size).toBe(0);
    expect(db.tables.navigator_case_documents).toHaveLength(0);
  });

  it('when two live documents share the same extracted text, deleting one keeps the points the other still supports', async () => {
    const db = fakeDb(); const s = memoryStore();
    const text = 'Same synthetic text in two files.';
    await upload(db, s, { filename: 'first.pdf', mimeType: 'application/pdf', contentBase64: b64(PDF), extractedText: text });
    await upload(db, s, { filename: 'second.txt', mimeType: 'text/plain', contentBase64: b64(TEXT), extractedText: text });
    const [first, second] = db.tables.navigator_case_documents;
    db.tables.navigator_case_items.push(
      { id: 'p1', matter_id: MATTER, account_id: 'acc-1', document_id: documentKeyFor(text), document_record_id: first.id, analysis_id: 'basic-1', title: 'shared' },
    );
    const res = await handleDeleteDocument(json('DELETE'), env, MATTER, first.id, { fetcher: db.fetcher, authenticate: verified(), store: s.store });
    expect(res.status).toBe(200);
    expect((await res.json()).removedPoints).toBe(0);
    expect(db.tables.navigator_case_items).toHaveLength(1);
    expect(db.tables.navigator_case_items[0].document_record_id).toBe(second.id);
    expect(db.tables.navigator_case_analysis_syncs).toHaveLength(0);
    // Deleting the last supporting document removes the points.
    await handleDeleteDocument(json('DELETE'), env, MATTER, second.id, { fetcher: db.fetcher, authenticate: verified(), store: s.store });
    expect(db.tables.navigator_case_items).toHaveLength(0);
  });

  it('deleting a document also deletes the full reports saved for it, unless another copy of the same text remains', async () => {
    const db = fakeDb(); const s = memoryStore();
    const text = 'Synthetic text with saved reports.';
    const key = documentKeyFor(text);
    await upload(db, s, { filename: 'first.pdf', mimeType: 'application/pdf', contentBase64: b64(PDF), extractedText: text });
    await upload(db, s, { filename: 'second.txt', mimeType: 'text/plain', contentBase64: b64(TEXT), extractedText: text });
    const report = `reports/acc-1/${MATTER}/${key}/basic-0000abcd.json`;
    const otherDocReport = `reports/acc-1/${MATTER}/doc-ffffffff/basic-0000abcd.json`;
    s.objects.set(report, new Uint8Array([1])); s.objects.set(otherDocReport, new Uint8Array([1]));
    const [first, second] = db.tables.navigator_case_documents;
    await handleDeleteDocument(json('DELETE'), env, MATTER, first.id, { fetcher: db.fetcher, authenticate: verified(), store: s.store });
    expect(s.objects.has(report)).toBe(true);
    await handleDeleteDocument(json('DELETE'), env, MATTER, second.id, { fetcher: db.fetcher, authenticate: verified(), store: s.store });
    expect(s.objects.has(report)).toBe(false);
    expect(s.objects.has(otherDocReport)).toBe(true);
  });

  it('links points that were synced before their original arrived, when the original is uploaded', async () => {
    const db = fakeDb(); const s = memoryStore();
    const text = 'Synced before upload.';
    db.tables.navigator_case_items.push({ id: 'early', matter_id: MATTER, account_id: 'acc-1', document_id: documentKeyFor(text), document_record_id: null, analysis_id: 'basic-2', title: 'early' });
    await upload(db, s, { filename: 'late.pdf', mimeType: 'application/pdf', contentBase64: b64(PDF), extractedText: text });
    const docId = db.tables.navigator_case_documents[0].id;
    expect(db.tables.navigator_case_items[0].document_record_id).toBe(docId);
    expect(db.tables.navigator_case_documents[0].point_key).toBe(documentKeyFor(text));
  });

  it('a stranger cannot delete another account\'s document', async () => {
    const db = fakeDb(); const s = memoryStore();
    await upload(db, s, { filename: 'a.pdf', mimeType: 'application/pdf', contentBase64: b64(PDF) });
    const res = await handleDeleteDocument(json('DELETE'), env, MATTER, db.tables.navigator_case_documents[0].id, { fetcher: db.fetcher, authenticate: verified('parentB'), store: s.store });
    expect(res.status).toBe(404);
    expect(db.tables.navigator_case_documents[0].deleted_at).toBeFalsy();
    expect(s.objects.size).toBe(1);
  });

  it('removes its own bytes if the record cannot be written', async () => {
    const db = fakeDb(); const s = memoryStore();
    const original = db.fetcher;
    const failing = vi.fn(async (input: any, init?: RequestInit) => {
      if (String(input).includes('navigator_case_documents') && init?.method === 'POST') return new Response('x', { status: 500 });
      return original(input, init);
    }) as unknown as typeof fetch;
    const res = await handleUploadDocument(json('POST', { filename: 'a.pdf', mimeType: 'application/pdf', contentBase64: b64(PDF) }), env, MATTER, { fetcher: failing, authenticate: verified(), store: s.store });
    expect(res.status).toBe(503);
    expect(s.objects.size).toBe(0);
  });

  it('requires a verified sign-in before any storage access', async () => {
    const db = fakeDb(); const s = memoryStore();
    const res = await handleUploadDocument(json('POST', { filename: 'a.pdf', mimeType: 'application/pdf', contentBase64: b64(PDF) }), env, MATTER,
      { fetcher: db.fetcher, authenticate: async () => ({ status: 'denied' as const }), store: s.store });
    expect(res.status).toBe(401);
    expect(s.store.put).not.toHaveBeenCalled();
    expect(db.fetcher).not.toHaveBeenCalled();
  });
});

describe('documents follow the account to another device (offline)', () => {
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);
  const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46]);
  const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0, 0, 0, 0]), Buffer.from('WEBPVP8 ')]);
  const HEIC = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypheic'), Buffer.alloc(8)]);

  it('keeps photos of documents (PNG, JPEG, WebP, HEIC) and still checks their bytes', async () => {
    for (const [mimeType, bytes] of [['image/png', PNG], ['image/jpeg', JPEG], ['image/webp', WEBP], ['image/heic', HEIC]] as const) {
      const db = fakeDb(); const s = memoryStore();
      expect((await upload(db, s, { filename: 'photo', mimeType, contentBase64: b64(bytes) })).status).toBe(201);
    }
    const db = fakeDb(); const s = memoryStore();
    expect((await upload(db, s, { filename: 'fake.png', mimeType: 'image/png', contentBase64: b64(PDF) })).status).toBe(415);
    expect(s.objects.size).toBe(0);
  });

  it('adds the text to a document first saved without it, so the analysed copy reaches other devices', async () => {
    const db = fakeDb(); const s = memoryStore();
    await upload(db, s, { filename: 'a.pdf', mimeType: 'application/pdf', contentBase64: b64(PDF) });
    expect(db.tables.navigator_case_documents[0].text_storage_path).toBeNull();
    const again = await (await upload(db, s, { filename: 'a.pdf', mimeType: 'application/pdf', contentBase64: b64(PDF), extractedText: 'Page 1 text' })).json();
    expect(again.duplicate).toBe(true);
    expect(again.document.hasExtractedText).toBe(true);
    expect(again.document.documentKey).toBe(documentKeyFor('Page 1 text'));
    expect(s.objects.size).toBe(2);
    // A third save with text changes nothing: the first text stays.
    await upload(db, s, { filename: 'a.pdf', mimeType: 'application/pdf', contentBase64: b64(PDF), extractedText: 'Other text' });
    expect(s.objects.size).toBe(2);
    expect(db.tables.navigator_case_documents[0].point_key).toBe(documentKeyFor('Page 1 text'));
  });

  it('serves the extracted text to its owner only; another account and a missing id get the same not-found', async () => {
    const db = fakeDb(); const s = memoryStore();
    await upload(db, s, { filename: 'a.pdf', mimeType: 'application/pdf', contentBase64: b64(PDF), extractedText: 'Page 1 text' });
    const docId = db.tables.navigator_case_documents[0].id;
    const owner = await handleDocumentText(json('GET'), env, MATTER, docId, { fetcher: db.fetcher, authenticate: verified('parentA'), store: s.store });
    expect(owner.status).toBe(200);
    expect(await owner.json()).toEqual({ text: 'Page 1 text' });
    const other = await handleDocumentText(json('GET'), env, MATTER, docId, { fetcher: db.fetcher, authenticate: verified('parentB'), store: s.store });
    expect(other.status).toBe(404);
    const bogus = await handleDocumentText(json('GET'), env, MATTER, 'not-a-uuid', { fetcher: db.fetcher, authenticate: verified('parentA'), store: s.store });
    expect(bogus.status).toBe(404);
    const signedOut = await handleDocumentText(json('GET'), env, MATTER, docId, { fetcher: db.fetcher, authenticate: async () => ({ status: 'denied' as const }), store: s.store } as any);
    expect(signedOut.status).toBe(401);
  });

  it('says plainly when a document has no text yet', async () => {
    const db = fakeDb(); const s = memoryStore();
    await upload(db, s, { filename: 'a.pdf', mimeType: 'application/pdf', contentBase64: b64(PDF) });
    const docId = db.tables.navigator_case_documents[0].id;
    const res = await handleDocumentText(json('GET'), env, MATTER, docId, { fetcher: db.fetcher, authenticate: verified('parentA'), store: s.store });
    expect(res.status).toBe(404);
    expect((await res.json()).code).toBe('TEXT_NOT_FOUND');
  });

  it("the case routes never use fetch's redirect: 'error', which Cloudflare Workers rejects before sending", () => {
    for (const file of ['_parent-cases.ts', '_case-documents.ts', '_case-analysis-reports.ts']) {
      const source = readFileSync(new URL(`../functions/api/${file}`, import.meta.url), 'utf8');
      expect(source, file).not.toMatch(/redirect:\s*['"]error['"]/);
    }
  });
});
