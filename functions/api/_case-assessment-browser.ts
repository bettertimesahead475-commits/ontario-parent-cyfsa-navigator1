// Browser files are inputs to this request only. A time-limited, encrypted report
// permits retry after a dropped response without a second charge or another model call.
import { jobObjectUrl } from './_analysis-jobs';
import { normalizeSupabaseKey } from './_supabase-key';
import { resolveSupabaseTarget } from './_supabase-target';
import { CaseError, type CaseEnv } from './_parent-cases';
import type { CaseDocumentText } from '../../src/utils/caseWorkspace/caseSourcePacket';
import type { CaseAssessmentView } from '../../src/utils/caseWorkspace/assessmentExport';

import { BINDER_LIMIT_CHARS, BINDER_LIMIT_FILES, BINDER_RECOVERY_HEADER } from '../../shared/browserAssessmentLimits';
const MAX_BODY_BYTES = 1_600_000;
const WINDOW_MS = 24 * 60 * 60 * 1000;
const OBJECT_ID = /^caseassess_[0-9a-f]{32}$/;
const KEY = /^[0-9a-f]{64}$/;

export interface BrowserAssessmentEnv extends CaseEnv {
  CASE_ASSESSMENT_BROWSER_ENABLED?: string;
  CASE_ASSESSMENT_BROWSER_RETENTION_CONFIRMED?: string;
}

export interface BrowserReportPointer {
  kind: 'browser-assessment-v1';
  objectId: string;
  expiresAt: number;
}

function invalid(): CaseError {
  return new CaseError(400, 'INVALID_BROWSER_SOURCES', 'Select readable files from this case before requesting an assessment.');
}
export function recoveryKey(request: Request) {
  const key = request.headers.get(BINDER_RECOVERY_HEADER);
  return key && KEY.test(key) ? key : null;
}
export function browserSources(value: unknown): CaseDocumentText[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > BINDER_LIMIT_FILES) throw invalid();
  const distinct = new Set<string>();
  let chars = 0;
  const sources = value.map((item: unknown) => {
    if (!item || typeof item !== 'object') throw invalid();
    const { name, text } = item as { name?: unknown; text?: unknown };
    if (typeof name !== 'string' || !name.trim() || name.length > 240 ||
        /[\u0000-\u001f\u007f]/.test(name) || typeof text !== 'string' || !text.trim()) throw invalid();
    chars += text.length;
    if (chars > BINDER_LIMIT_CHARS) {
      throw new CaseError(413, 'SOURCE_SET_TOO_LARGE', 'These files are too large for one assessment. Select fewer files.');
    }
    const identity = JSON.stringify([name.trim(), text]);
    if (distinct.has(identity)) throw invalid();
    distinct.add(identity);
    return { documentName: name.trim(), extractedText: text, identity };
  });
  // A reordered selection is the same paid assessment.
  return sources.sort((a, b) => a.identity < b.identity ? -1 : 1)
    .map(({ documentName, extractedText }, i) => ({ documentId: 'browser-' + i, documentName, extractedText }));
}

export async function boundedAssessmentBody(request: Request): Promise<Record<string, unknown>> {
  const reader = request.body?.getReader();
  if (!reader) throw invalid();
  const bytes = new Uint8Array(MAX_BODY_BYTES);
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.byteLength > MAX_BODY_BYTES) {
        void reader.cancel().catch(() => {});
        throw new CaseError(413, 'ASSESSMENT_INPUT_TOO_LARGE', 'These files are too large for one assessment.');
      }
      bytes.set(value, size);
      size += value.byteLength;
    }
    const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size)));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw invalid();
    return parsed as Record<string, unknown>;
  } catch (error) {
    if (error instanceof CaseError) throw error;
    throw invalid();
  } finally {
    reader.releaseLock();
  }
}

const expired = () => new CaseError(410, 'BROWSER_REPORT_UNAVAILABLE',
  'This assessment was already generated. Open it on the browser that requested it or use your downloaded copy. Nothing new was charged.');

async function importKey(hex: string) {
  return crypto.subtle.importKey('raw', Uint8Array.from(hex.match(/../g)!, pair => parseInt(pair, 16)), 'AES-GCM', false, ['encrypt', 'decrypt']);
}

function aad(account: string, matter: string, pointer: BrowserReportPointer) {
  return new TextEncoder().encode(JSON.stringify([pointer.kind, account, matter, pointer.objectId, pointer.expiresAt]));
}

function tempStorage(env: CaseEnv) {
  const target = resolveSupabaseTarget(env);
  const key = normalizeSupabaseKey(target.serviceRoleKey);
  if (!target.url || !key) throw new CaseError(503, 'ASSESSMENT_RECOVERY_UNAVAILABLE', 'Temporary report recovery is unavailable.');
  return { base: target.url, headers: { apikey: key, Authorization: 'Bearer ' + key } };
}

export async function saveBrowserReport(
  env: CaseEnv, fetcher: typeof fetch, account: string, matter: string, secret: string, view: CaseAssessmentView,
): Promise<BrowserReportPointer> {
  const pointer: BrowserReportPointer = {
    kind: 'browser-assessment-v1', objectId: 'caseassess_' + crypto.randomUUID().replaceAll('-', ''),
    expiresAt: Date.now() + WINDOW_MS,
  };
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(account, matter, pointer) },
    await importKey(secret), new TextEncoder().encode(JSON.stringify(view)));
  const payload = new Uint8Array(iv.byteLength + ciphertext.byteLength);
  payload.set(iv);
  payload.set(new Uint8Array(ciphertext), iv.byteLength);
  const store = tempStorage(env);
  const response = await fetcher(jobObjectUrl(store.base, pointer.objectId, 'write'), {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(8000),
    headers: { ...store.headers, 'Content-Type': 'application/octet-stream', 'x-upsert': 'false' }, body: payload,
  });
  if (!response.ok) throw new CaseError(503, 'ASSESSMENT_RECOVERY_UNAVAILABLE', 'Temporary report recovery is unavailable.');
  return pointer;
}

export async function loadBrowserReport(
  env: CaseEnv, fetcher: typeof fetch, account: string, matter: string, secret: string | null, pointer: BrowserReportPointer,
): Promise<CaseAssessmentView> {
  if (!secret || !OBJECT_ID.test(pointer.objectId) || !Number.isFinite(pointer.expiresAt) || Date.now() >= pointer.expiresAt) throw expired();
  const store = tempStorage(env);
  const response = await fetcher(jobObjectUrl(store.base, pointer.objectId, 'read'), {
    headers: store.headers, redirect: 'manual', signal: AbortSignal.timeout(8000),
  });
  if (response.status === 404 || response.status === 400) throw expired();
  if (!response.ok) throw new CaseError(503, 'ASSESSMENT_RECOVERY_UNAVAILABLE', 'Temporary report recovery is unavailable.');
  try {
    const payload = new Uint8Array(await response.arrayBuffer());
    const bytes = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: payload.subarray(0, 12),
      additionalData: aad(account, matter, pointer) }, await importKey(secret), payload.subarray(12));
    return JSON.parse(new TextDecoder().decode(bytes)) as CaseAssessmentView;
  } catch {
    throw expired();
  }
}
