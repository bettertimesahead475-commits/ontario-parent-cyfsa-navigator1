/**
 * Isolated staging producer (issue #248). Off by default.
 *
 * Enqueues only an opaque job ID onto the isolated queue, after:
 *   1. the request is a POST,
 *   2. ISOLATED_STAGING_PRODUCER_ENABLED is exactly 'true',
 *   3. the isolated producer configuration is valid (fail-closed),
 *   4. the caller is authenticated by an injected verifier, and
 *   5. the caller owns the job, checked by an injected lookup on the isolated database.
 * The producer never reads credentials, never creates credit reservations, and never sends document text or entitlement
 * fields. Entitlement is enforced downstream, on the isolated database, when the consumer runs the job.
 */
import { createAnalyzerQueueMessage } from './_analyzer-queue-contract';
import { assertIsolatedStagingEnvironment, type IsolatedEnv } from '../../shared/isolatedStagingAnalyzer';

const JOB_ID = /^job_[A-Za-z0-9_-]{8,64}$/;

export interface IsolatedProducerEnv extends IsolatedEnv {
  ISOLATED_STAGING_PRODUCER_ENABLED?: string;
  ISOLATED_JOBS_QUEUE_BINDING?: { send(message: unknown): Promise<unknown> };
}

export interface IsolatedProducerDeps {
  /** Verifies the caller. Absent means every request is refused. */
  authenticate?: (request: Request) => Promise<{ uid: string } | null>;
  /** Checks ownership of a job on the isolated database. Absent means every request is refused. */
  ownsJob?: (uid: string, jobId: string) => Promise<boolean>;
}

const json = (body: unknown, status: number): Response =>
  Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

export async function handleIsolatedStagingEnqueue(
  request: Request,
  env: IsolatedProducerEnv,
  deps: IsolatedProducerDeps = {},
): Promise<Response> {
  if (request.method !== 'POST') return json({ code: 'METHOD_NOT_ALLOWED' }, 405);
  if (env.ISOLATED_STAGING_PRODUCER_ENABLED !== 'true') return json({ code: 'ISOLATED_PRODUCER_DISABLED', retryable: false }, 503);

  try {
    assertIsolatedStagingEnvironment(env, 'producer');
  } catch {
    // The reasons name variables only. They are not returned to the caller.
    console.error('[ISOLATED_PRODUCER_CONFIG_REJECTED]');
    return json({ code: 'ISOLATED_PRODUCER_NOT_CONFIGURED', retryable: false }, 503);
  }
  if (!env.ISOLATED_JOBS_QUEUE_BINDING || typeof env.ISOLATED_JOBS_QUEUE_BINDING.send !== 'function') {
    return json({ code: 'ISOLATED_QUEUE_UNCONFIGURED', retryable: false }, 503);
  }
  if (!deps.authenticate) return json({ code: 'UNAUTHENTICATED' }, 401);
  const user = await deps.authenticate(request);
  if (!user) return json({ code: 'UNAUTHENTICATED' }, 401);

  let payload: unknown;
  try { payload = await request.json(); } catch { return json({ code: 'INVALID_REQUEST' }, 400); }
  const jobId = payload && typeof payload === 'object' ? (payload as { jobId?: unknown }).jobId : undefined;
  if (typeof jobId !== 'string' || !JOB_ID.test(jobId)) return json({ code: 'INVALID_REQUEST' }, 400);

  if (!deps.ownsJob) return json({ code: 'ISOLATED_OWNERSHIP_UNCONFIGURED', retryable: false }, 503);
  let owned: boolean;
  try {
    owned = await deps.ownsJob(user.uid, jobId);
  } catch {
    return json({ code: 'ISOLATED_OWNERSHIP_UNAVAILABLE', retryable: true }, 503);
  }
  // Not owned and not found look the same to the caller, so job IDs cannot be probed.
  if (!owned) return json({ code: 'JOB_NOT_FOUND' }, 404);

  try {
    await env.ISOLATED_JOBS_QUEUE_BINDING.send(createAnalyzerQueueMessage(jobId));
  } catch {
    return json({ code: 'ISOLATED_QUEUE_UNAVAILABLE', retryable: true }, 503);
  }
  return json({ status: 'queued', jobId }, 202);
}
