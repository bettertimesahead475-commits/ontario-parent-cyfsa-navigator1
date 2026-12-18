/**
 * Original document storage for a case: upload, list, download and delete.
 *
 * Controls:
 *  - bytes live in a PRIVATE bucket (case_documents) and are only reached through the owner-checked
 *    download route, never through a public or guessable URL;
 *  - storage paths are built from the verified account, the case and the file's SHA-256 only, so a
 *    user-supplied file name cannot change where bytes are written (no path traversal);
 *  - the type is checked from the file's own bytes (PDF header, DOCX zip header, valid UTF-8 text),
 *    not only from the declared MIME type;
 *  - identical content in the same case is stored once and returned as the existing record;
 *  - delete removes the stored bytes first and marks the record deleted second, so a retry after a
 *    failure is safe; listings never show storage paths.
 * Retention: no automatic deletion is active. Documents keep retain_until NULL, which the sweep
 * (_case-retention.ts) ignores. A parent deletes a document at any time from the case workspace. A
 * retention period is only introduced after the owner approves the final policy (advance warnings and
 * export first); see engineering/RETENTION_POLICY.md. Live use needs the bucket and migration approved
 * (see supabase/migrations_pending_approval/create_navigator_case_items.sql).
 */
import { CaseError, createRest, resolveActiveAccount, run, type CaseEnv, type Rest } from './_parent-cases';
import { verifyFirebaseRequest } from './_auth-check';
import { resolveSupabaseTarget } from './_supabase-target';
import { stableHash } from '../../src/utils/caseWorkspace/analysisToWorkspace';

export const CASE_DOCUMENT_BUCKET = 'case_documents';
export const MAX_ORIGINAL_BYTES = 15 * 1024 * 1024;
export const MAX_TEXT_CHARS = 2_000_000;
const ALLOWED_TYPES = new Set([
  'application/pdf', 'text/plain', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  // Photos of letters and court papers. The analyzer reads them by OCR; the case keeps the photo itself.
  'image/png', 'image/jpeg', 'image/webp', 'image/heic', 'image/heif',
]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Deps = Parameters<typeof run>[2] & { store?: ObjectStore };

/** Private object storage. Keys are server-built; callers never pass a free-form path. */
export interface ObjectStore {
  put(key: string, bytes: Uint8Array, mimeType: string): Promise<void>;
  get(key: string): Promise<Response | null>;
  remove(keys: string[]): Promise<void>;
  /** Object names under a folder prefix, relative to it. Used to find a document's saved reports. */
  list?(prefix: string, limit: number): Promise<string[]>;
}

/** Saved analysis reports for one document live under this folder (see _case-analysis-reports.ts). */
export function documentReportPrefix(accountId: string, matterId: string, documentKey: string): string {
  return `reports/${accountId}/${matterId}/${documentKey}/`;
}

export function supabaseObjectStore(env: CaseEnv, fetcher: typeof fetch): ObjectStore {
  const base = resolveSupabaseTarget(env).url;
  const key = (resolveSupabaseTarget(env).serviceRoleKey ?? '').trim();
  if (!base || !key) throw new CaseError(503, 'CASE_DATABASE_UNAVAILABLE');
  const headers = { apikey: key, Authorization: `Bearer ${key}` };
  const url = (path: string) => new URL(`/storage/v1/object/${CASE_DOCUMENT_BUCKET}/${path}`, base).toString();
  return {
    async put(objectKey, bytes, mimeType) {
      const res = await fetcher(url(objectKey), {
        method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(20000),
        headers: { ...headers, 'Content-Type': mimeType, 'x-upsert': 'false' }, body: bytes,
      });
      if (!res.ok) throw new CaseError(503, 'CASE_STORAGE_UNAVAILABLE');
    },
    async get(objectKey) {
      const res = await fetcher(url(objectKey), { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(20000), headers });
      if (res.status === 404) return null;
      if (!res.ok) throw new CaseError(503, 'CASE_STORAGE_UNAVAILABLE');
      return res;
    },
    async remove(keys) {
      if (keys.length === 0) return;
      const res = await fetcher(`${base.replace(/\/$/, '')}/storage/v1/object/${CASE_DOCUMENT_BUCKET}`, {
        method: 'DELETE', redirect: 'manual', signal: AbortSignal.timeout(20000),
        headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ prefixes: keys }),
      });
      if (!res.ok) throw new CaseError(503, 'CASE_STORAGE_UNAVAILABLE');
    },
    async list(prefix, limit) {
      const res = await fetcher(new URL(`/storage/v1/object/list/${CASE_DOCUMENT_BUCKET}`, base).toString(), {
        method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(10000),
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ prefix: prefix.replace(/\/$/, ''), limit, sortBy: { column: 'name', order: 'asc' } }),
      });
      if (!res.ok) throw new CaseError(503, 'CASE_STORAGE_UNAVAILABLE');
      const rows = await res.json() as unknown;
      if (!Array.isArray(rows)) throw new CaseError(503, 'CASE_STORAGE_UNAVAILABLE');
      return rows.map(r => String((r as { name?: unknown }).name ?? '')).filter(n => n.endsWith('.json'));
    },
  };
}

const hex = (buffer: ArrayBuffer) => Array.from(new Uint8Array(buffer), b => b.toString(16).padStart(2, '0')).join('');
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', bytes));
}

/** The file's own bytes must match its declared type. Returns the verified type or throws. */
export function verifyContent(bytes: Uint8Array, mimeType: string): void {
  if (mimeType === 'application/pdf') {
    if (!(bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46)) throw new CaseError(415, 'UNSUPPORTED_FILE', 'This file is not a PDF.');
    return;
  }
  if (mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
    if (!(bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04)) throw new CaseError(415, 'UNSUPPORTED_FILE', 'This file is not a Word document.');
    return;
  }
  if (mimeType === 'image/png') {
    if (!(bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47)) throw new CaseError(415, 'UNSUPPORTED_FILE', 'This file is not a PNG image.');
    return;
  }
  if (mimeType === 'image/jpeg') {
    if (!(bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)) throw new CaseError(415, 'UNSUPPORTED_FILE', 'This file is not a JPEG image.');
    return;
  }
  if (mimeType === 'image/webp') {
    const riff = String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF' && String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP';
    if (!riff) throw new CaseError(415, 'UNSUPPORTED_FILE', 'This file is not a WebP image.');
    return;
  }
  if (mimeType === 'image/heic' || mimeType === 'image/heif') {
    // ISO base media file: a box size, then 'ftyp', then a HEIF brand.
    const box = String.fromCharCode(...bytes.slice(4, 8));
    const brand = String.fromCharCode(...bytes.slice(8, 12));
    if (box !== 'ftyp' || !/^(heic|heix|hevc|hevx|heim|heis|hevm|hevs|mif1|msf1)$/.test(brand)) {
      throw new CaseError(415, 'UNSUPPORTED_FILE', 'This file is not a HEIC photo.');
    }
    return;
  }
  if (mimeType === 'text/plain') {
    try { new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { throw new CaseError(415, 'UNSUPPORTED_FILE', 'This text file is not valid UTF-8.'); }
    return;
  }
  throw new CaseError(415, 'UNSUPPORTED_FILE', 'This file type is not supported.');
}

function decodeBase64(value: string): Uint8Array {
  const clean = value.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.length % 4 !== 0) throw new CaseError(400, 'INVALID_REQUEST', 'The file data is not valid.');
  const binary = atob(clean);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

/** Storage keys come only from the account, the case and the content hash. Names never reach a path. */
export function originalKey(accountId: string, matterId: string, sha: string): string {
  return `${accountId}/${matterId}/${sha}.bin`;
}
export function textKey(accountId: string, matterId: string, sha: string): string {
  return `${accountId}/${matterId}/${sha}.txt`;
}

/** Keep the displayed name plain: no path characters, no control characters, bounded length. */
export function safeFilename(value: unknown): string {
  if (typeof value !== 'string') throw new CaseError(400, 'INVALID_REQUEST', 'A file name is required.');
  const cleaned = value.replace(/[\u0000-\u001f\u007f\\/:*?"<>|]/g, '').trim().slice(0, 255);
  if (!cleaned) throw new CaseError(400, 'INVALID_REQUEST', 'A file name is required.');
  return cleaned;
}

function publicRecord(row: any) {
  return {
    id: row.id,
    filename: row.filename,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
    sha256: row.sha256,
    hasExtractedText: Boolean(row.text_storage_path),
    // Document key the analysis reports are saved under (a hash of the extracted text). No storage path is exposed.
    documentKey: typeof row.point_key === 'string' && /^doc-[0-9a-f]{8}$/.test(row.point_key) ? row.point_key : null,
    createdAt: row.created_at,
  };
}

async function requireOwnedMatter(rest: Rest, accountId: string, matterId: string) {
  if (!UUID.test(matterId)) throw new CaseError(404, 'CASE_NOT_FOUND', 'Case not found.');
  const rows = await rest('GET', `navigator_matter_members?select=matter_id&matter_id=eq.${matterId}&account_id=eq.${accountId}&role=eq.OWNER&limit=2`);
  if (!Array.isArray(rows) || rows.length !== 1) throw new CaseError(404, 'CASE_NOT_FOUND', 'Case not found.');
}

export async function uploadDocument(rest: Rest, store: ObjectStore, uid: string, email: string | null, matterId: string, body: Record<string, any>) {
  const account = await resolveActiveAccount(rest, uid, email);
  await requireOwnedMatter(rest, account.id, matterId);
  const filename = safeFilename(body.filename);
  if (typeof body.mimeType !== 'string' || !ALLOWED_TYPES.has(body.mimeType)) throw new CaseError(415, 'UNSUPPORTED_FILE', 'This file type is not supported.');
  if (typeof body.contentBase64 !== 'string' || body.contentBase64.length > Math.ceil(MAX_ORIGINAL_BYTES * 4 / 3) + 8) {
    throw new CaseError(413, 'FILE_TOO_LARGE', 'This file is too large to keep.');
  }
  const bytes = decodeBase64(body.contentBase64);
  if (bytes.length === 0 || bytes.length > MAX_ORIGINAL_BYTES) throw new CaseError(413, 'FILE_TOO_LARGE', 'This file is too large to keep.');
  verifyContent(bytes, body.mimeType);
  const sha = await sha256Hex(bytes);

  const existing = await rest('GET', `navigator_case_documents?select=*&matter_id=eq.${matterId}&sha256=eq.${sha}&deleted_at=is.null&limit=1`);
  if (Array.isArray(existing) && existing[0]) {
    // A document saved at upload time has no text yet. When the analysis later sends the text, it is added once.
    const added = await addMissingText(rest, store, account.id, matterId, existing[0], body.extractedText);
    return { document: publicRecord(added ?? existing[0]), duplicate: true };
  }

  let textPath: string | null = null;
  let textBytes: Uint8Array | null = null;
  if (body.extractedText !== undefined && body.extractedText !== null) {
    if (typeof body.extractedText !== 'string' || body.extractedText.length > MAX_TEXT_CHARS) throw new CaseError(413, 'TEXT_TOO_LARGE', 'The extracted text is too large.');
    textBytes = new TextEncoder().encode(body.extractedText);
    textPath = textKey(account.id, matterId, sha);
  }

  const path = originalKey(account.id, matterId, sha);
  await store.put(path, bytes, body.mimeType);
  try {
    // Both objects exist before the record is written. Any failure after the first put removes what we wrote.
    if (textBytes && textPath) await store.put(textPath, textBytes, 'text/plain; charset=utf-8');
    const pointKey = typeof body.extractedText === 'string' && body.extractedText.trim() ? pointDocumentKey(body.extractedText) : null;
    const inserted = await rest('POST', 'navigator_case_documents?select=*', {
      matter_id: matterId, account_id: account.id, filename, mime_type: body.mimeType, size_bytes: bytes.length,
      sha256: sha, storage_path: path, text_storage_path: textPath, point_key: pointKey,
    }, 'return=representation');
    const row = Array.isArray(inserted) ? inserted[0] : null;
    if (!row?.id) throw new CaseError(503, 'CASE_DATABASE_UNAVAILABLE');
    if (pointKey) {
      // Points synced before this record existed are linked to it now. Points already linked elsewhere keep their link.
      await rest('PATCH', `navigator_case_items?matter_id=eq.${matterId}&account_id=eq.${account.id}&document_id=eq.${encodeURIComponent(pointKey)}&document_record_id=is.null&select=id`,
        { document_record_id: row.id }, 'return=minimal');
    }
    return { document: publicRecord(row), duplicate: false };
  } catch (error) {
    // Undo our own bytes if the record was not written, so nothing is left without a record.
    await store.remove([path, ...(textPath ? [textPath] : [])]).catch(() => undefined);
    throw error;
  }
}

/**
 * Adds extracted text to an existing record that has none. A record that already has text keeps it: the text a
 * report was saved against never changes underneath it. Returns the updated row, or null when nothing changed.
 */
export async function addMissingText(rest: Rest, store: ObjectStore, accountId: string, matterId: string, row: Record<string, any>, extractedText: unknown) {
  if (row.text_storage_path || typeof extractedText !== 'string' || !extractedText.trim()) return null;
  if (row.account_id !== accountId) return null;
  if (extractedText.length > MAX_TEXT_CHARS) throw new CaseError(413, 'TEXT_TOO_LARGE', 'The extracted text is too large.');
  const textPath = textKey(accountId, matterId, String(row.sha256));
  await store.put(textPath, new TextEncoder().encode(extractedText), 'text/plain; charset=utf-8');
  const pointKey = pointDocumentKey(extractedText);
  try {
    const updated = await rest('PATCH',
      `navigator_case_documents?id=eq.${row.id}&account_id=eq.${accountId}&text_storage_path=is.null&select=*`,
      { text_storage_path: textPath, point_key: pointKey }, 'return=representation');
    const next = Array.isArray(updated) ? updated[0] : null;
    if (!next) {
      // Another request added text first. Ours is not referenced by any record, so it is removed.
      await store.remove([textPath]).catch(() => undefined);
      return null;
    }
    await rest('PATCH', `navigator_case_items?matter_id=eq.${matterId}&account_id=eq.${accountId}&document_id=eq.${encodeURIComponent(pointKey)}&document_record_id=is.null&select=id`,
      { document_record_id: next.id }, 'return=minimal');
    return next;
  } catch (error) {
    await store.remove([textPath]).catch(() => undefined);
    throw error;
  }
}

/** Owner-only read of the text extracted from a document, so another device can show and analyse it. */
export async function documentText(rest: Rest, store: ObjectStore, uid: string, email: string | null, matterId: string, docId: string) {
  if (!UUID.test(docId)) throw new CaseError(404, 'DOCUMENT_NOT_FOUND', 'Document not found.');
  const account = await resolveActiveAccount(rest, uid, email);
  await requireOwnedMatter(rest, account.id, matterId);
  const rows = await rest('GET', `navigator_case_documents?select=*&id=eq.${docId}&matter_id=eq.${matterId}&account_id=eq.${account.id}&deleted_at=is.null&limit=1`);
  const row = Array.isArray(rows) ? rows[0] : null;
  if (!row) throw new CaseError(404, 'DOCUMENT_NOT_FOUND', 'Document not found.');
  if (!row.text_storage_path) throw new CaseError(404, 'TEXT_NOT_FOUND', 'This document has no extracted text yet.');
  const object = await store.get(row.text_storage_path);
  if (!object) throw new CaseError(404, 'TEXT_NOT_FOUND', 'This document has no extracted text yet.');
  return { text: await object.text() };
}

/**
 * The key analysis points carry for a document. The analyzer sync derives it from the extracted text
 * (see documentKeyFor in src/utils/caseWorkspace/syncClient.ts), not from the record id, so deletion must
 * use the same derivation to find the points. Keep this in step with documentKeyFor.
 */
export function pointDocumentKey(extractedText: string): string {
  return `doc-${stableHash(extractedText.trim())}`;
}

export async function listDocuments(rest: Rest, uid: string, email: string | null, matterId: string) {
  const account = await resolveActiveAccount(rest, uid, email);
  await requireOwnedMatter(rest, account.id, matterId);
  const rows = await rest('GET', `navigator_case_documents?select=*&matter_id=eq.${matterId}&account_id=eq.${account.id}&deleted_at=is.null&order=created_at.asc&limit=500`);
  if (!Array.isArray(rows)) throw new CaseError(503, 'CASE_DATABASE_UNAVAILABLE');
  return { items: rows.map(publicRecord) };
}

/** Owner-only download of the original bytes. Missing or deleted records look the same as other people's. */
export async function documentFile(rest: Rest, store: ObjectStore, uid: string, email: string | null, matterId: string, docId: string) {
  if (!UUID.test(docId)) throw new CaseError(404, 'DOCUMENT_NOT_FOUND', 'Document not found.');
  const account = await resolveActiveAccount(rest, uid, email);
  await requireOwnedMatter(rest, account.id, matterId);
  const rows = await rest('GET', `navigator_case_documents?select=*&id=eq.${docId}&matter_id=eq.${matterId}&account_id=eq.${account.id}&deleted_at=is.null&limit=1`);
  const row = Array.isArray(rows) ? rows[0] : null;
  if (!row) throw new CaseError(404, 'DOCUMENT_NOT_FOUND', 'Document not found.');
  const object = await store.get(row.storage_path);
  if (!object) throw new CaseError(404, 'DOCUMENT_NOT_FOUND', 'Document not found.');
  return { object, filename: row.filename as string, mimeType: row.mime_type as string };
}

/** Removes the stored bytes first, then marks the record deleted. Safe to repeat. */
export async function deleteDocument(rest: Rest, store: ObjectStore, uid: string, email: string | null, matterId: string, docId: string) {
  if (!UUID.test(docId)) throw new CaseError(404, 'DOCUMENT_NOT_FOUND', 'Document not found.');
  const account = await resolveActiveAccount(rest, uid, email);
  await requireOwnedMatter(rest, account.id, matterId);
  const rows = await rest('GET', `navigator_case_documents?select=*&id=eq.${docId}&matter_id=eq.${matterId}&account_id=eq.${account.id}&limit=1`);
  const row = Array.isArray(rows) ? rows[0] : null;
  if (!row) throw new CaseError(404, 'DOCUMENT_NOT_FOUND', 'Document not found.');
  if (row.deleted_at) return { deleted: true, alreadyDeleted: true };
  const removed = await removeDocumentRow(rest, store, row);
  return { deleted: true, alreadyDeleted: false, removedPoints: removed.removedPoints };
}

/**
 * The one removal path, used by a parent's delete and by the retention sweep. Order matters: bytes first
 * (a failure leaves the record so the removal can be retried), then the points derived from this document
 * and their sync records, then the record itself. Ownership must be checked by the caller.
 */
export async function removeDocumentRow(rest: Rest, store: ObjectStore, row: Record<string, any>): Promise<{ removedPoints: number }> {
  const docId = String(row.id);
  const matterId = String(row.matter_id);
  const accountId = String(row.account_id);
  // Points are keyed by the extracted text. Read the key before the bytes are removed, for records that predate point_key.
  let pointKey: string | null = row.point_key ?? null;
  if (!pointKey && row.text_storage_path) {
    const text = await store.get(row.text_storage_path);
    if (text) pointKey = pointDocumentKey(await text.text());
  }
  // Another live record with the same extracted text still supports these points, so they stay with it.
  let successor: string | null = null;
  if (pointKey) {
    const same = await rest('GET', `navigator_case_documents?select=id,created_at&matter_id=eq.${matterId}&point_key=eq.${encodeURIComponent(pointKey)}&deleted_at=is.null&order=created_at.asc&limit=50`);
    if (!Array.isArray(same)) throw new CaseError(503, 'CASE_DATABASE_UNAVAILABLE');
    successor = (same as { id: string }[]).find(r => r.id !== docId)?.id ?? null;
  }
  await store.remove([row.storage_path, ...(row.text_storage_path ? [row.text_storage_path] : [])]);
  // With no other copy of the same text left in this case, the full reports saved for it go too.
  if (pointKey && !successor && store.list) {
    const prefix = documentReportPrefix(accountId, matterId, pointKey);
    const names = await store.list(prefix, 1000);
    await store.remove(names.map(name => prefix + name));
  }

  // Points linked to this record, plus legacy points keyed by the text but not yet linked.
  const linked = await rest('GET', `navigator_case_items?select=id,analysis_id&matter_id=eq.${matterId}&account_id=eq.${accountId}&document_record_id=eq.${encodeURIComponent(docId)}&limit=5000`);
  const legacy = pointKey && !successor
    ? await rest('GET', `navigator_case_items?select=id,analysis_id&matter_id=eq.${matterId}&account_id=eq.${accountId}&document_id=eq.${encodeURIComponent(pointKey)}&document_record_id=is.null&limit=5000`)
    : [];
  if (!Array.isArray(linked) || !Array.isArray(legacy)) throw new CaseError(503, 'CASE_DATABASE_UNAVAILABLE');

  if (successor) {
    await rest('PATCH', `navigator_case_items?matter_id=eq.${matterId}&account_id=eq.${accountId}&document_record_id=eq.${encodeURIComponent(docId)}&select=id`,
      { document_record_id: successor }, 'return=minimal');
    if (pointKey) {
      await rest('PATCH', `navigator_case_items?matter_id=eq.${matterId}&account_id=eq.${accountId}&document_id=eq.${encodeURIComponent(pointKey)}&document_record_id=is.null&select=id`,
        { document_record_id: successor }, 'return=minimal');
    }
    await rest('PATCH', `navigator_case_documents?id=eq.${docId}&account_id=eq.${accountId}&select=id`, { deleted_at: new Date().toISOString() }, 'return=representation');
    return { removedPoints: 0 };
  }

  const removed = [...linked, ...legacy] as { id: string; analysis_id: string }[];
  const analysisIds = new Set(removed.map(r => r.analysis_id));
  if (removed.length > 0) {
    await rest('DELETE', `navigator_case_items?matter_id=eq.${matterId}&account_id=eq.${accountId}&document_record_id=eq.${encodeURIComponent(docId)}`);
    if (pointKey) {
      await rest('DELETE', `navigator_case_items?matter_id=eq.${matterId}&account_id=eq.${accountId}&document_id=eq.${encodeURIComponent(pointKey)}&document_record_id=is.null`);
    }
  }
  // A sync record left behind would stop the same analysis from being added again later.
  for (const analysisId of analysisIds) {
    await rest('DELETE', `navigator_case_analysis_syncs?matter_id=eq.${matterId}&account_id=eq.${accountId}&analysis_id=eq.${encodeURIComponent(analysisId)}`);
  }
  await rest('PATCH', `navigator_case_documents?id=eq.${docId}&account_id=eq.${accountId}&select=id`, { deleted_at: new Date().toISOString() }, 'return=representation');
  return { removedPoints: removed.length };
}

// ---- Route handlers ----

export function handleUploadDocument(request: Request, env: CaseEnv, matterId: string, deps: Deps = {}): Promise<Response> {
  return withJson(request, env, deps, async (rest, store, uid, email, body) => uploadDocument(rest, store, uid, email, matterId, body), 201);
}
export function handleListDocuments(request: Request, env: CaseEnv, matterId: string, deps: Deps = {}): Promise<Response> {
  return run(request, env, deps, (rest, uid, email) => listDocuments(rest, uid, email, matterId));
}
export function handleDocumentText(request: Request, env: CaseEnv, matterId: string, docId: string, deps: Deps = {}): Promise<Response> {
  return run(request, env, deps, (rest, uid, email) => documentText(rest, storeFor(env, deps), uid, email, matterId, docId));
}
export function handleDeleteDocument(request: Request, env: CaseEnv, matterId: string, docId: string, deps: Deps = {}): Promise<Response> {
  return run(request, env, deps, (rest, uid, email) => deleteDocument(rest, storeFor(env, deps), uid, email, matterId, docId));
}
export async function handleDocumentFile(request: Request, env: CaseEnv, matterId: string, docId: string, deps: Deps = {}): Promise<Response> {
  try {
    const identity = await (deps.authenticate ?? verifyFirebaseRequest)(request, env);
    if (identity.status !== 'verified') return Response.json({ code: 'SIGN_IN_REQUIRED', error: 'Sign in to open this document.' }, { status: 401, headers: { 'Cache-Control': 'no-store' } });
    const rest = createRest(env, deps.fetcher || fetch);
    const file = await documentFile(rest, storeFor(env, deps), identity.uid, identity.email, matterId, docId);
    const name = file.filename.replace(/"/g, '');
    return new Response(file.object.body, {
      status: 200,
      headers: {
        'Content-Type': file.mimeType,
        'Content-Disposition': `attachment; filename="${name}"`,
        'Cache-Control': 'no-store, private',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (error) {
    if (error instanceof CaseError) return Response.json({ code: error.code, error: error.message }, { status: error.status, headers: { 'Cache-Control': 'no-store' } });
    return Response.json({ code: 'CASE_REQUEST_FAILED', error: 'Document request could not be completed.' }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
  }
}

function storeFor(env: CaseEnv, deps: Deps): ObjectStore {
  return deps.store ?? supabaseObjectStore(env, deps.fetcher || fetch);
}

async function withJson(request: Request, env: CaseEnv, deps: Deps, action: (rest: Rest, store: ObjectStore, uid: string, email: string | null, body: Record<string, any>) => Promise<unknown>, status: number) {
  let body: unknown;
  try { body = await request.json(); } catch {
    return Response.json({ code: 'INVALID_REQUEST', error: 'A JSON request body is required.' }, { status: 400, headers: { 'Cache-Control': 'no-store' } });
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return Response.json({ code: 'INVALID_REQUEST', error: 'A JSON request body is required.' }, { status: 400, headers: { 'Cache-Control': 'no-store' } });
  }
  return run(request, env, deps, (rest, uid, email) => action(rest, storeFor(env, deps), uid, email, body as Record<string, any>), status);
}
