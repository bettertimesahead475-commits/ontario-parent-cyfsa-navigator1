/**
 * Isolated staging job creation with idempotency (issue #248). Off by default.
 *
 * POST flow, each step fail-closed:
 *   1. POST only; ISOLATED_STAGING_JOBS_ENABLED exactly 'true'.
 *   2. Isolated configuration valid (origin, no production binding) and isolated Firebase project configured.
 *   3. Bearer token verified against the isolated Firebase project (audience and issuer are checked).
 *   4. Strict body validation. Document text is capped.
 *   5. Job ID = hash(owner, requestKey). A retry with the same key finds the same job. Another owner gets 409.
 *   6. New jobs need an entitlement reservation on the isolated database. The default refuses.
 *   7. Input stored at inputs/<jobId>.json (create-once), job row created, opaque message enqueued.
 * Every database call uses the isolated env and the guarded fetch: the origin check refuses other hosts and redirects.
 */
import { createAnalyzerQueueMessage } from './_analyzer-queue-contract';
import {
  createDurableJob,
  putDurableObjectOnce,
  readDurableJob,
  type AnalyzerQueueBinding,
  type DurableJobRecord,
} from './_durable-analysis-jobs';
import { verifyFirebaseRequest } from './_auth-check';
import { reserveIsolatedEntitlement } from './_isolated-staging-entitlement';
import {
  createIsolatedNetworkGuard,
  isolatedDatabaseEnv,
  isolatedFirebaseEnv,
  type IsolatedEnv,
} from '../../shared/isolatedStagingAnalyzer';

export const MAX_DOCUMENT_CHARS = 200_000;
const REQUEST_KEY = /^[A-Za-z0-9_-]{8,128}$/;

export interface IsolatedCreateEnv extends IsolatedEnv {
  ISOLATED_STAGING_JOBS_ENABLED?: string;
  ISOLATED_FIREBASE_PROJECT_ID?: string;
  FIREBASE_PROJECT_ID?: string;
  ISOLATED_JOBS_QUEUE_BINDING?: AnalyzerQueueBinding;
}

export interface IsolatedCreateDeps {
  verifyUser?: (request: Request, firebaseEnv: { FIREBASE_PROJECT_ID: string }) => Promise<{ uid: string } | null>;
  /** The database layer. Tests replace it. Production uses the isolated database through the guarded fetch. */
  durable?: {
    readDurableJob: typeof readDurableJob;
    createDurableJob: typeof createDurableJob;
    putDurableObjectOnce: typeof putDurableObjectOnce;
  };
  reserveEntitlement?: typeof reserveIsolatedEntitlement;
  /** Injected inner fetch for the isolated origin (tests). */
  innerFetch?: typeof fetch;
}

const json = (body: unknown, status: number): Response => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

/** Stable job ID for one owner and one client request key. Hashing keeps the key and owner out of the ID. */
export async function deriveIsolatedJobId(uid: string, requestKey: string): Promise<string> {
  const bytes = new TextEncoder().encode(`${uid}\n${requestKey}`);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  return `job_${hex.slice(0, 24)}`;
}

function parseBody(payload: unknown): { requestKey: string; mode: 'fast' | 'full'; documentText: string; fileName: string | null } | null {
  if (!payload || typeof payload !== 'object') return null;
  const p = payload as Record<string, unknown>;
  if (typeof p.requestKey !== 'string' || !REQUEST_KEY.test(p.requestKey)) return null;
  if (p.mode !== undefined && p.mode !== 'fast' && p.mode !== 'full') return null;
  if (typeof p.documentText !== 'string' || p.documentText.trim().length === 0 || p.documentText.length > MAX_DOCUMENT_CHARS) return null;
  if (p.fileName !== undefined && (typeof p.fileName !== 'string' || p.fileName.length > 255)) return null;
  return {
    requestKey: p.requestKey,
    mode: p.mode === 'full' ? 'full' : 'fast',
    documentText: p.documentText,
    fileName: typeof p.fileName === 'string' ? p.fileName : null,
  };
}

export async function handleIsolatedStagingCreate(request: Request, env: IsolatedCreateEnv, deps: IsolatedCreateDeps = {}): Promise<Response> {
  if (request.method !== 'POST') return json({ code: 'METHOD_NOT_ALLOWED' }, 405);
  if (env?.ISOLATED_STAGING_JOBS_ENABLED !== 'true') return json({ code: 'ISOLATED_JOBS_DISABLED', retryable: false }, 503);

  let db: ReturnType<typeof isolatedDatabaseEnv>;
  let firebaseEnv: ReturnType<typeof isolatedFirebaseEnv>;
  try {
    db = isolatedDatabaseEnv(env);
    firebaseEnv = isolatedFirebaseEnv(env);
  } catch {
    console.error('[ISOLATED_JOBS_CONFIG_REJECTED]');
    return json({ code: 'ISOLATED_JOBS_NOT_CONFIGURED', retryable: false }, 503);
  }
  if (!env.ISOLATED_JOBS_QUEUE_BINDING || typeof env.ISOLATED_JOBS_QUEUE_BINDING.send !== 'function') {
    return json({ code: 'ISOLATED_QUEUE_UNCONFIGURED', retryable: false }, 503);
  }

  const verify = deps.verifyUser ?? (async (req: Request, fe: { FIREBASE_PROJECT_ID: string }) => {
    const result = await verifyFirebaseRequest(req, fe);
    return result.status === 'verified' ? { uid: result.uid } : null;
  });
  let user: { uid: string } | null;
  try {
    user = await verify(request, firebaseEnv);
  } catch {
    return json({ code: 'AUTH_UNAVAILABLE', retryable: true }, 503);
  }
  if (!user) return json({ code: 'UNAUTHENTICATED' }, 401);

  let payload: unknown;
  try { payload = await request.json(); } catch { return json({ code: 'INVALID_REQUEST' }, 400); }
  const body = parseBody(payload);
  if (!body) return json({ code: 'INVALID_REQUEST' }, 400);

  const fetcher = createIsolatedNetworkGuard(db.origin, deps.innerFetch ?? fetch);
  const durable = deps.durable ?? { readDurableJob, createDurableJob, putDurableObjectOnce };
  const scoped = { ...db } as unknown as Parameters<typeof readDurableJob>[0];
  const jobId = await deriveIsolatedJobId(user.uid, body.requestKey);

  let existing: DurableJobRecord | null;
  try {
    existing = await durable.readDurableJob(scoped, jobId, fetcher);
  } catch {
    return json({ code: 'ISOLATED_STORE_UNAVAILABLE', retryable: true }, 503);
  }
  if (existing) {
    if (existing.owner_uid !== user.uid) return json({ code: 'JOB_CONFLICT', retryable: false }, 409);
    // Same owner and same key: no new reservation or job. Re-enqueue only a job that is still queued, so a lost message is recovered.
    if (existing.status === 'queued') {
      try { await env.ISOLATED_JOBS_QUEUE_BINDING.send(createAnalyzerQueueMessage(jobId)); } catch {
        return json({ code: 'ISOLATED_QUEUE_UNAVAILABLE', retryable: true }, 503);
      }
    }
    return json({ status: existing.status, jobId, idempotent: true }, existing.status === 'queued' ? 202 : 200);
  }

  const reserveEntitlement = deps.reserveEntitlement ?? reserveIsolatedEntitlement;
  let entitlement: Awaited<ReturnType<typeof reserveIsolatedEntitlement>>;
  try {
    entitlement = await reserveEntitlement(user.uid, jobId, { ...db } as Record<string, unknown>, fetcher);
  } catch {
    return json({ code: 'ENTITLEMENT_UNAVAILABLE', retryable: true }, 503);
  }
  if (entitlement.status !== 'reserved') return json({ code: entitlement.code, retryable: false }, 403);

  const inputKey = `inputs/${jobId}.json`;
  try {
    await durable.putDurableObjectOnce(scoped, inputKey, { documentText: body.documentText, fileName: body.fileName }, fetcher);
    await durable.createDurableJob(scoped, {
      job_id: jobId,
      owner_uid: user.uid,
      mode: body.mode,
      input_key: inputKey,
      session_id: entitlement.sessionId,
      reservation_id: entitlement.reservationId,
      owner_bypass: false,
      attempt_count: 0,
    }, fetcher);
  } catch {
    return json({ code: 'ISOLATED_STORE_UNAVAILABLE', retryable: true }, 503);
  }

  try {
    await env.ISOLATED_JOBS_QUEUE_BINDING.send(createAnalyzerQueueMessage(jobId));
  } catch {
    // The row exists as queued. A retry with the same key re-enqueues it.
    return json({ code: 'ISOLATED_QUEUE_UNAVAILABLE', retryable: true, jobId }, 503);
  }
  return json({ status: 'queued', jobId, idempotent: false }, 202);
}
