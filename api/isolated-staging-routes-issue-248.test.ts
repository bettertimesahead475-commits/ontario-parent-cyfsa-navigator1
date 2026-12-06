/**
 * Route-level synthetic tests for the isolated staging job route (issue #248).
 * Calls the published Pages entry point (onRequestPost). The real Firebase verifier runs. Only the database layer,
 * the entitlement hook and the verifier's success result are synthetic. No network, no provider, no live resource.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const FIXTURE = 'https://isolatedfixture000000000000.supabase.co';
const LIVE_A = 'https://nxfhvebzzobegubefcda.supabase.co';
const LIVE_B = 'https://qboidsfpjuxeqtfotryj.supabase.co';
const ISOLATED_PROJECT = 'isolated-staging-test';
const LIVE_PROJECT = 'cyfsa-live-project';
const FAKE = 'synthetic-not-a-secret';
const UID = 'user_owner_synthetic';
const KEY = 'client-request-key-001';

const mocks = vi.hoisted(() => ({
  verify: vi.fn(),
  read: vi.fn(),
  create: vi.fn(),
  put: vi.fn(),
  entitlement: vi.fn(),
  release: vi.fn(),
}));

vi.mock('../functions/api/_auth-check', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../functions/api/_auth-check')>();
  return { ...actual, verifyFirebaseRequest: (...args: Parameters<typeof actual.verifyFirebaseRequest>) => mocks.verify(...args) };
});
vi.mock('../functions/api/_durable-analysis-jobs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../functions/api/_durable-analysis-jobs')>();
  return {
    ...actual,
    readDurableJob: (...args: unknown[]) => mocks.read(...args),
    createDurableJob: (...args: unknown[]) => mocks.create(...args),
    putDurableObjectOnce: (...args: unknown[]) => mocks.put(...args),
  };
});
vi.mock('../functions/api/_isolated-staging-entitlement', () => ({
  reserveIsolatedEntitlement: (...args: unknown[]) => mocks.entitlement(...args),
  releaseIsolatedEntitlement: (...args: unknown[]) => mocks.release(...args),
}));

import { onRequestPost } from '../functions/api/isolated-staging/jobs';
import { deriveIsolatedJobId } from '../functions/api/_isolated-staging-jobs';
import { NATIVE_API_ROUTES } from '../functions/api/_native-api-routes';
import { createIsolatedNetworkGuard } from '../shared/isolatedStagingAnalyzer';

const segment = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
/** A structurally valid token minted for the live project. The real verifier must refuse it by audience, before any key fetch. */
const liveProjectToken = () => {
  const now = Math.floor(Date.now() / 1000);
  return [
    segment({ alg: 'RS256', kid: 'key-id' }),
    segment({ aud: LIVE_PROJECT, iss: `https://securetoken.google.com/${LIVE_PROJECT}`, sub: UID, iat: now, exp: now + 3600, auth_time: now }),
    'c2ln',
  ].join('.');
};

const configured = (extra: Record<string, unknown> = {}) => ({
  ISOLATED_STAGING_JOBS_ENABLED: 'true',
  APP_ENVIRONMENT: 'staging',
  ISOLATED_STAGING_DATABASE_ORIGIN: FIXTURE,
  STAGING_SUPABASE_URL: FIXTURE,
  STAGING_SUPABASE_SERVICE_ROLE_KEY: FAKE,
  ISOLATED_FIREBASE_PROJECT_ID: ISOLATED_PROJECT,
  ISOLATED_JOBS_QUEUE_BINDING: { send: vi.fn(async () => ({})) },
  ...extra,
});
const post = (body: unknown, headers: Record<string, string> = { Authorization: 'Bearer synthetic' }) =>
  new Request('https://pages.test/api/isolated-staging/jobs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
const validBody = { requestKey: KEY, mode: 'fast', documentText: 'Synthetic case note.', fileName: 'synthetic.txt' };
const queueSend = (env: Record<string, unknown>) => (env.ISOLATED_JOBS_QUEUE_BINDING as { send: ReturnType<typeof vi.fn> }).send;

beforeEach(async () => {
  vi.clearAllMocks();
  // Verified caller: the verifier returns the owner. Tests that need the real verifier override this.
  mocks.verify.mockResolvedValue({ status: 'verified', uid: UID, email: null, emailVerified: true });
  mocks.read.mockResolvedValue(null);
  mocks.create.mockResolvedValue({ job_id: 'x', owner_uid: UID, status: 'queued' });
  mocks.put.mockResolvedValue('created');
  // Default: no entitlement reservation is built, so creation must refuse.
  mocks.entitlement.mockResolvedValue({ status: 'refused', code: 'FREE_TRIAL_NOT_ENABLED', httpStatus: 403, retryable: false });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('route is disabled by default (issue #248)', () => {
  it('returns 503 and touches nothing when the flag is unset or not exactly true', async () => {
    for (const flag of [undefined, 'false', 'TRUE', '1']) {
      const env = configured({ ISOLATED_STAGING_JOBS_ENABLED: flag });
      const res = await onRequestPost({ request: post(validBody), env: env as never });
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ code: 'ISOLATED_JOBS_DISABLED' });
    }
    expect(mocks.verify).not.toHaveBeenCalled();
    expect(mocks.read).not.toHaveBeenCalled();
  });

  it('refuses while the database origin is the placeholder', async () => {
    const env = configured({ ISOLATED_STAGING_DATABASE_ORIGIN: 'https://isolated-staging-placeholder.invalid', STAGING_SUPABASE_URL: 'https://isolated-staging-placeholder.invalid' });
    const res = await onRequestPost({ request: post(validBody), env: env as never });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: 'ISOLATED_JOBS_NOT_CONFIGURED' });
    expect(mocks.read).not.toHaveBeenCalled();
  });

  it('refuses a live origin even when configured as isolated', async () => {
    for (const live of [LIVE_A, LIVE_B]) {
      const env = configured({ ISOLATED_STAGING_DATABASE_ORIGIN: live, STAGING_SUPABASE_URL: live });
      expect((await onRequestPost({ request: post(validBody), env: env as never })).status).toBe(503);
    }
    expect(mocks.read).not.toHaveBeenCalled();
  });

  it('refuses when the isolated Firebase project is missing or equal to the live project', async () => {
    const missing = configured({ ISOLATED_FIREBASE_PROJECT_ID: undefined });
    expect((await onRequestPost({ request: post(validBody), env: missing as never })).status).toBe(503);
    const same = configured({ FIREBASE_PROJECT_ID: ISOLATED_PROJECT });
    expect((await onRequestPost({ request: post(validBody), env: same as never })).status).toBe(503);
    expect(mocks.verify).not.toHaveBeenCalled();
  });

  it('refuses a production label and any production Supabase binding', async () => {
    for (const bad of [{ APP_ENVIRONMENT: 'production' }, { PRODUCTION_SUPABASE_URL: LIVE_B }]) {
      const env = configured(bad);
      expect((await onRequestPost({ request: post(validBody), env: env as never })).status).toBe(503);
    }
    expect(mocks.read).not.toHaveBeenCalled();
  });

  it('refuses when no queue binding is configured', async () => {
    const env = configured({ ISOLATED_JOBS_QUEUE_BINDING: undefined });
    expect((await onRequestPost({ request: post(validBody), env: env as never })).status).toBe(503);
  });

  it('rejects non-POST methods', async () => {
    const env = configured();
    const res = await onRequestPost({ request: new Request('https://pages.test/api/isolated-staging/jobs', { method: 'GET' }), env: env as never });
    expect(res.status).toBe(405);
  });
});

describe('authentication uses the isolated Firebase project (issue #248)', () => {
  it('refuses a live-project token by audience, with no key fetch, using the real verifier', async () => {
    mocks.verify.mockImplementation(async (...args: unknown[]) => {
      const actual = await vi.importActual<typeof import('../functions/api/_auth-check')>('../functions/api/_auth-check');
      return actual.verifyFirebaseRequest(...(args as Parameters<typeof actual.verifyFirebaseRequest>));
    });
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    try {
      const env = configured();
      const res = await onRequestPost({ request: post(validBody, { Authorization: 'Bearer ' + liveProjectToken() }), env: env as never });
      expect(res.status).toBe(401);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(mocks.read).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a missing bearer token is refused before any database call', async () => {
    mocks.verify.mockResolvedValue({ status: 'denied' });
    const env = configured();
    const res = await onRequestPost({ request: post(validBody, {}), env: env as never });
    expect(res.status).toBe(401);
    expect(mocks.read).not.toHaveBeenCalled();
  });

  it('an unavailable verifier fails closed with a retryable 503', async () => {
    mocks.verify.mockRejectedValue(new Error('jwks down'));
    const res = await onRequestPost({ request: post(validBody), env: configured() as never });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: 'AUTH_UNAVAILABLE', retryable: true });
  });
});

describe('body validation (issue #248)', () => {
  it('rejects malformed bodies before any database call', async () => {
    const bad: unknown[] = [
      { ...validBody, requestKey: 'short' },
      { ...validBody, requestKey: 'has spaces in it' },
      { ...validBody, mode: 'quick' },
      { ...validBody, documentText: '   ' },
      { ...validBody, documentText: 'x'.repeat(200_001) },
      { ...validBody, fileName: 'x'.repeat(256) },
      { ...validBody, uid: 'attacker' },
    ];
    for (const body of bad.slice(0, 6)) {
      expect((await onRequestPost({ request: post(body), env: configured() as never })).status).toBe(400);
    }
    expect(mocks.read).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
    // Extra fields are ignored: the owner comes from the verifier, not the body.
    mocks.entitlement.mockResolvedValue({ status: 'refused', code: 'FREE_TRIAL_NOT_ENABLED', httpStatus: 403, retryable: false });
    const res = await onRequestPost({ request: post(bad[6]), env: configured() as never });
    expect(res.status).toBe(403);
    expect(mocks.entitlement.mock.calls[0][0]).toMatchObject({ uid: UID });
  });

  it('rejects a body that is not JSON', async () => {
    const req = new Request('https://pages.test/api/isolated-staging/jobs', { method: 'POST', headers: { Authorization: 'Bearer s' }, body: '{not json' });
    expect((await onRequestPost({ request: req, env: configured() as never })).status).toBe(400);
  });
});

describe('job creation and idempotency (issue #248)', () => {
  it('without an entitlement reservation, creates nothing and enqueues nothing (default)', async () => {
    const env = configured();
    const res = await onRequestPost({ request: post(validBody), env: env as never });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'FREE_TRIAL_NOT_ENABLED', retryable: false });
    expect(mocks.put).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
    expect(queueSend(env)).not.toHaveBeenCalled();
  });

  it('a reserved entitlement stores the input, creates the job and enqueues only the opaque ID (202)', async () => {
    mocks.entitlement.mockResolvedValue({ status: 'reserved', uid: UID, jobId: 'job', sessionId: 'sess', reservationId: 'res_synth', tier: 'Basic' });
    const env = configured();
    const res = await onRequestPost({ request: post(validBody), env: env as never });
    expect(res.status).toBe(202);
    const body = await res.json() as { jobId: string; status: string };
    expect(body.status).toBe('queued');
    expect(body.jobId).toBe(await deriveIsolatedJobId(UID, KEY));
    expect(mocks.put).toHaveBeenCalledWith(expect.anything(), `inputs/${body.jobId}.json`, { documentText: validBody.documentText, fileName: 'synthetic.txt' }, expect.any(Function));
    const jobArg = mocks.create.mock.calls[0][1];
    expect(jobArg).toMatchObject({ job_id: body.jobId, owner_uid: UID, mode: 'fast', owner_bypass: false, reservation_id: 'res_synth' });
    expect(queueSend(env).mock.calls).toEqual([[{ version: 1, jobId: body.jobId }]]);
  });

  it('a retry with the same key returns the same job and does not create or reserve again', async () => {
    const jobId = await deriveIsolatedJobId(UID, KEY);
    mocks.read.mockResolvedValue({ job_id: jobId, owner_uid: UID, status: 'completed' });
    const env = configured();
    const res = await onRequestPost({ request: post(validBody), env: env as never });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'completed', jobId, idempotent: true });
    expect(mocks.entitlement).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
    expect(queueSend(env)).not.toHaveBeenCalled();
  });

  it('a retry of a still-queued job re-enqueues it, so a lost message is recovered', async () => {
    const jobId = await deriveIsolatedJobId(UID, KEY);
    mocks.read.mockResolvedValue({ job_id: jobId, owner_uid: UID, status: 'queued' });
    const env = configured();
    const res = await onRequestPost({ request: post(validBody), env: env as never });
    expect(res.status).toBe(202);
    expect(queueSend(env).mock.calls).toEqual([[{ version: 1, jobId }]]);
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('a job owned by another user is a 409 conflict and nothing is sent', async () => {
    const jobId = await deriveIsolatedJobId(UID, KEY);
    mocks.read.mockResolvedValue({ job_id: jobId, owner_uid: 'someone_else', status: 'completed' });
    const env = configured();
    const res = await onRequestPost({ request: post(validBody), env: env as never });
    expect(res.status).toBe(409);
    expect(queueSend(env)).not.toHaveBeenCalled();
  });

  it('the job ID depends on the owner and the key, and reveals neither', async () => {
    const a = await deriveIsolatedJobId(UID, KEY);
    expect(a).toMatch(/^job_[0-9a-f]{24}$/);
    expect(a).toBe(await deriveIsolatedJobId(UID, KEY));
    expect(a).not.toBe(await deriveIsolatedJobId('other_user', KEY));
    expect(a).not.toBe(await deriveIsolatedJobId(UID, 'another-request-key'));
    expect(a).not.toContain(UID);
    expect(a).not.toContain(KEY);
  });

  it('a store failure before the job exists is a retryable 503 and enqueues nothing', async () => {
    mocks.entitlement.mockResolvedValue({ status: 'reserved', uid: UID, jobId: 'job', sessionId: 'sess', reservationId: 'res_synth', tier: 'Basic' });
    mocks.create.mockRejectedValue(new Error('store down'));
    const env = configured();
    const res = await onRequestPost({ request: post(validBody), env: env as never });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: 'ISOLATED_STORE_UNAVAILABLE', retryable: true });
    expect(queueSend(env)).not.toHaveBeenCalled();
    // No job row holds the reservation, so it is released.
    expect(mocks.release).toHaveBeenCalledTimes(1);
    expect(mocks.release.mock.calls[0][0]).toMatchObject({ reservationId: 'res_synth' });
  });

  it('a queue failure after the row exists is retryable, and the retry re-enqueues the same job', async () => {
    mocks.entitlement.mockResolvedValue({ status: 'reserved', uid: UID, jobId: 'job', sessionId: 'sess', reservationId: 'res_synth', tier: 'Basic' });
    const env = configured({ ISOLATED_JOBS_QUEUE_BINDING: { send: vi.fn().mockRejectedValueOnce(new Error('queue down')).mockResolvedValue({}) } });
    const first = await onRequestPost({ request: post(validBody), env: env as never });
    expect(first.status).toBe(503);
    const jobId = (await first.json() as { jobId: string }).jobId;
    expect(jobId).toBe(await deriveIsolatedJobId(UID, KEY));
    // The row now exists as queued. The retry takes the idempotent path and re-enqueues it.
    mocks.read.mockResolvedValue({ job_id: jobId, owner_uid: UID, status: 'queued' });
    const second = await onRequestPost({ request: post(validBody), env: env as never });
    expect(second.status).toBe(202);
    expect(queueSend(env).mock.calls.at(-1)).toEqual([{ version: 1, jobId }]);
    expect(mocks.create).toHaveBeenCalledTimes(1);
  });
});

describe('database access stays on the isolated origin (issue #248)', () => {
  it('every database call receives isolated settings only and a fetch that refuses live origins', async () => {
    mocks.entitlement.mockResolvedValue({ status: 'reserved', uid: UID, jobId: 'job', sessionId: 'sess', reservationId: 'res_synth', tier: 'Basic' });
    const env = configured({ PRODUCTION_SUPABASE_SERVICE_ROLE_KEY: undefined, GEMINI_API_KEY: FAKE, ANTHROPIC_API_KEY: FAKE });
    await onRequestPost({ request: post(validBody), env: env as never });
    for (const call of [...mocks.read.mock.calls, ...mocks.put.mock.calls, ...mocks.create.mock.calls]) {
      const scopedEnv = call[0] as Record<string, unknown>;
      expect(scopedEnv.STAGING_SUPABASE_URL).toBe(FIXTURE);
      expect(scopedEnv.APP_ENVIRONMENT).toBe('staging');
      expect(scopedEnv).not.toHaveProperty('PRODUCTION_SUPABASE_URL');
      expect(scopedEnv).not.toHaveProperty('ANTHROPIC_API_KEY');
      expect(scopedEnv).not.toHaveProperty('GEMINI_API_KEY');
      const fetcher = call[call.length - 1] as typeof fetch;
      await expect(fetcher(`${LIVE_A}/rest/v1/rpc/x`)).rejects.toThrow(/refused a non-isolated origin/);
    }
    expect(mocks.read.mock.calls.length + mocks.put.mock.calls.length).toBeGreaterThan(0);
  });

  it('a redirect from the isolated origin is refused and never followed to another origin', async () => {
    const inner = vi.fn(async (_input: unknown, _init?: RequestInit) => new Response(null, { status: 302, headers: { Location: `${LIVE_A}/rest/v1/x` } }));
    const guard = createIsolatedNetworkGuard(FIXTURE, inner as unknown as typeof fetch);
    await expect(guard(`${FIXTURE}/rest/v1/x`)).rejects.toThrow(/refused a redirect/);
    expect(inner.mock.calls[0][1]).toMatchObject({ redirect: 'manual' });
  });

  it('a redirect injected through the real route is a fail-closed 503, and no job is created', async () => {
    mocks.entitlement.mockResolvedValue({ status: 'reserved', uid: UID, jobId: 'job', sessionId: 'sess', reservationId: 'res_synth', tier: 'Basic' });
    mocks.read.mockImplementation(async (_env: unknown, _id: string, fetcher: typeof fetch) => {
      // The durable helper would call the guarded fetch. A redirect from it must abort the call.
      await fetcher(`${FIXTURE}/rest/v1/redirect-me`);
      return null;
    });
    const guardedInner = vi.fn(async () => new Response(null, { status: 307, headers: { Location: LIVE_B } }));
    vi.stubGlobal('fetch', guardedInner);
    try {
      const env = configured();
      const res = await onRequestPost({ request: post(validBody), env: env as never });
      expect(res.status).toBe(503);
      expect(mocks.create).not.toHaveBeenCalled();
      expect(queueSend(env)).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('published route is registered (issue #248)', () => {
  it('lists POST for the isolated job route, so other methods get a precise 405 instead of the bridge', () => {
    expect(NATIVE_API_ROUTES['/api/isolated-staging/jobs']).toEqual(['POST']);
  });
});
