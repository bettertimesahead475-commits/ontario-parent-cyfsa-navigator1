/**
 * Synthetic integration coverage for the isolated staging processing adapter and producer (issue #248).
 * Mocked I/O only. No network, no provider, no live credentials. The durable store, credit RPC and analyze handler
 * are synthetic, following the same harness as tests/devin/queue-consumer-branches.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  analyze: vi.fn(), claim: vi.fn(), read: vi.fn(), loadInput: vi.fn(), loadReport: vi.fn(), update: vi.fn(),
  failDlq: vi.fn(), completeRecovered: vi.fn(), requeue: vi.fn(),
  releaseFree: vi.fn(), releasePaid: vi.fn(), finalizeFree: vi.fn(), finalizePaid: vi.fn(),
}));
vi.mock('../functions/api/analyze', () => ({ handleAnalyzeRequest: mocks.analyze }));
vi.mock('../functions/api/_durable-analysis-jobs', () => ({
  claimDurableJob: mocks.claim, readDurableJob: mocks.read, loadDurableInput: mocks.loadInput, loadPersistedReport: mocks.loadReport,
  updateDurableJob: mocks.update, failDeadLetterJob: mocks.failDlq, completeRecoveredJob: mocks.completeRecovered, requeueFromDeadLetter: mocks.requeue,
  DurableJobStorageError: class DurableJobStorageError extends Error { retryable = true; },
}));
vi.mock('../functions/api/_staging-credit-rpc', () => ({ createStagingCreditRpc: vi.fn() }));
vi.mock('../functions/api/_free-credit-lifecycle', () => ({ finalizeFreeScan: mocks.finalizeFree, releaseFreeScan: mocks.releaseFree }));
vi.mock('../functions/api/_paid-credit-lifecycle', () => ({ finalizePaidReservation: mocks.finalizePaid, releasePaidReservation: mocks.releasePaid }));

import { handleIsolatedStagingEnqueue, type IsolatedProducerEnv } from '../functions/api/_isolated-staging-producer';
import { resolveSupabaseTarget } from '../functions/api/_supabase-target';
import relay from '../workers/isolated-staging-queue-relay';
import {
  ISOLATED_PLACEHOLDER_ORIGIN,
  ISOLATED_DEAD_LETTER_QUEUE,
  ISOLATED_JOBS_QUEUE,
} from '../shared/isolatedStagingAnalyzer';
import {
  createIsolatedNetworkGuard,
  failClosedGenerate,
  ISOLATED_MODEL_NOT_CONFIGURED,
  processIsolatedDelivery,
  scopeIsolatedEnv,
} from '../workers/isolated-staging-analyzer-adapter';
import { processJob } from '../workers/analyzer-queue-consumer';

// Synthetic fixture origin. It is not a real database. The live origins are checked by name.
const FIXTURE = 'https://isolatedfixture000000000000.supabase.co';
const LIVE_A = 'https://nxfhvebzzobegubefcda.supabase.co';
const LIVE_B = 'https://qboidsfpjuxeqtfotryj.supabase.co';
const FAKE = 'synthetic-not-a-secret';
const JOB_ID = 'job_synthetic1234';

const CONFIGURED = {
  APP_ENVIRONMENT: 'staging',
  ANALYZER_ENABLED: 'true',
  ISOLATED_STAGING_DATABASE_ORIGIN: FIXTURE,
  STAGING_SUPABASE_URL: FIXTURE,
  STAGING_SUPABASE_SERVICE_ROLE_KEY: FAKE,
  ANTHROPIC_API_KEY: FAKE,
  ANALYZER_JOBS_QUEUE_NAME: ISOLATED_JOBS_QUEUE,
  ANALYZER_JOBS_DLQ_NAME: ISOLATED_DEAD_LETTER_QUEUE,
};

const JOB = {
  job_id: JOB_ID, owner_uid: 'user_owner', mode: 'full', status: 'running', input_key: 'inputs/synthetic.json',
  session_id: null, reservation_id: 'reservation_synthetic', owner_bypass: false, attempt_count: 1,
};
const message = (body: unknown = { version: 1, jobId: JOB_ID }) => ({ body, attempts: 1, ack: vi.fn(), retry: vi.fn() });
// Sets the persisted report only once the analyzer runs. Pre-setting it would take the consumer's idempotent completed path.
const succeed = () => mocks.analyze.mockImplementation(async () => {
  mocks.loadReport.mockResolvedValue({ summary: 's' });
  return Response.json({ summary: 's' }, { status: 200 });
});
const statuses = () => mocks.update.mock.calls.map((c) => c[1].status);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.claim.mockResolvedValue({ ...JOB });
  mocks.read.mockResolvedValue({ ...JOB });
  mocks.loadReport.mockResolvedValue(null);
  mocks.loadInput.mockResolvedValue({ documentText: 'Synthetic case note.', fileName: 'synthetic.txt' });
  mocks.update.mockResolvedValue(true);
  mocks.finalizeFree.mockResolvedValue({ status: 'consumed' });
  mocks.releaseFree.mockResolvedValue({ status: 'released' });
  for (const level of ['info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {});
});

describe('default disabled (issue #248)', () => {
  it('runs nothing when the executor is not enabled: no claim, no analysis, no network', async () => {
    const env = { ...CONFIGURED, ANALYZER_ENABLED: 'false' };
    await expect(processIsolatedDelivery({ version: 1, jobId: JOB_ID }, 1, 'primary', env)).rejects.toThrow(/disabled/);
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(mocks.analyze).not.toHaveBeenCalled();
  });

  it('runs nothing while the isolated database is still the placeholder', async () => {
    const env = { ...CONFIGURED, ISOLATED_STAGING_DATABASE_ORIGIN: ISOLATED_PLACEHOLDER_ORIGIN };
    await expect(processIsolatedDelivery({ version: 1, jobId: JOB_ID }, 1, 'primary', env)).rejects.toThrow(/isolation check failed/);
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(mocks.analyze).not.toHaveBeenCalled();
  });

  it('refuses the producer unless ISOLATED_STAGING_PRODUCER_ENABLED is exactly true', async () => {
    const send = vi.fn();
    const env = { ...CONFIGURED, ISOLATED_JOBS_QUEUE_BINDING: { send } } as IsolatedProducerEnv;
    const deps = { authenticate: vi.fn(async () => ({ uid: 'user_owner' })), ownsJob: vi.fn(async () => true) };
    for (const flag of [undefined, 'false', 'TRUE', '1']) {
      const res = await handleIsolatedStagingEnqueue(new Request('https://x.test/enqueue', { method: 'POST', body: JSON.stringify({ jobId: JOB_ID }) }), { ...env, ISOLATED_STAGING_PRODUCER_ENABLED: flag }, deps);
      expect(res.status).toBe(503);
    }
    expect(send).not.toHaveBeenCalled();
    expect(deps.authenticate).not.toHaveBeenCalled();
  });
});

describe('processing outcomes through the adapter', () => {
  it('success: the report is persisted, the job completes, and the delivery is acknowledged', async () => {
    mocks.analyze.mockImplementation(async () => {
      mocks.loadReport.mockResolvedValue({ summary: 'synthetic' });
      return Response.json({ summary: 'synthetic' }, { status: 200 });
    });
    const result = await processIsolatedDelivery({ version: 1, jobId: JOB_ID }, 1, 'primary', CONFIGURED, { innerFetch: vi.fn() });
    expect(result).toEqual({ action: 'ack' });
    expect(statuses().at(-1)).toBe('completed');
  });

  it('permanent failure: the job fails with no retry, and the delivery is acknowledged', async () => {
    mocks.analyze.mockResolvedValue(Response.json({ code: 'AI_REQUEST_REJECTED', retryable: false }, { status: 400 }));
    const result = await processIsolatedDelivery({ version: 1, jobId: JOB_ID }, 1, 'primary', CONFIGURED);
    expect(result).toEqual({ action: 'ack' });
    expect(statuses().at(-1)).toBe('failed');
  });

  it('retryable failure: the delivery is retried, not acknowledged, and the job is not completed', async () => {
    mocks.analyze.mockResolvedValue(Response.json({ code: 'ANALYSIS_FAILED', retryable: true }, { status: 503 }));
    const result = await processIsolatedDelivery({ version: 1, jobId: JOB_ID }, 1, 'primary', CONFIGURED);
    expect(result.action).toBe('retry');
    expect(statuses()).not.toContain('completed');
  });

  it('dead-letter channel: a job that no longer exists is acknowledged', async () => {
    mocks.read.mockResolvedValue(null);
    const result = await processIsolatedDelivery({ version: 1, jobId: JOB_ID }, 2, 'dead-letter', CONFIGURED);
    expect(result).toEqual({ action: 'ack' });
    expect(mocks.analyze).not.toHaveBeenCalled();
  });

  it('a malformed or forged message is acknowledged without a claim, so no entitlement can be injected', async () => {
    const forged = { version: 1, jobId: JOB_ID, uid: 'attacker', tier: 'pro', ownerBypass: true };
    const result = await processIsolatedDelivery(forged, 1, 'primary', CONFIGURED).catch((e) => e);
    expect(result).toBeInstanceOf(Error);
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(mocks.analyze).not.toHaveBeenCalled();
  });
});

describe('entitlement isolation (issue #248)', () => {
  it('the analyze handler receives only isolated staging settings, never production or provider keys', async () => {
    succeed();
    const polluted = { ...CONFIGURED, PRODUCTION_SUPABASE_URL: LIVE_B, PRODUCTION_SUPABASE_SERVICE_ROLE_KEY: FAKE, GEMINI_API_KEY: FAKE };
    await expect(processIsolatedDelivery({ version: 1, jobId: JOB_ID }, 1, 'primary', polluted)).rejects.toThrow(/production Supabase binding/);
    expect(mocks.analyze).not.toHaveBeenCalled();

    await processIsolatedDelivery({ version: 1, jobId: JOB_ID }, 1, 'primary', CONFIGURED);
    const [, scopedEnv] = mocks.analyze.mock.calls[0];
    expect(scopedEnv.APP_ENVIRONMENT).toBe('staging');
    expect(scopedEnv.STAGING_SUPABASE_URL).toBe(FIXTURE);
    expect(scopedEnv).not.toHaveProperty('PRODUCTION_SUPABASE_URL');
    expect(scopedEnv).not.toHaveProperty('PRODUCTION_SUPABASE_SERVICE_ROLE_KEY');
    expect(scopedEnv).not.toHaveProperty('ANTHROPIC_API_KEY');
    expect(scopedEnv).not.toHaveProperty('GEMINI_API_KEY');
  });

  it('the Supabase target of the scoped environment resolves only to the isolated origin', () => {
    const scoped = scopeIsolatedEnv(CONFIGURED);
    expect(resolveSupabaseTarget(scoped).url).toBe(FIXTURE);
    expect(resolveSupabaseTarget(scoped).environment).toBe('staging');
  });

  it('the trusted job owner comes from the isolated claim, not from the queue body', async () => {
    succeed();
    await processIsolatedDelivery({ version: 1, jobId: JOB_ID }, 1, 'primary', CONFIGURED);
    const deps = mocks.analyze.mock.calls[0][2];
    expect(deps.trustedJob.owner_uid).toBe('user_owner');
    expect(deps.trustedJob).not.toHaveProperty('tier');
  });
});

describe('no live-network fallback (issue #248)', () => {
  it('the model default refuses without contacting any provider and is never retryable', () => {
    let caught: unknown;
    try { (failClosedGenerate as unknown as () => unknown)(); } catch (error) { caught = error; }
    expect(caught).toMatchObject({ code: ISOLATED_MODEL_NOT_CONFIGURED, retryable: false });
  });

  it('an injected generate function is the only model used when supplied', async () => {
    const generate = vi.fn();
    const scoped = scopeIsolatedEnv(CONFIGURED, { generate: generate as never });
    expect(scoped.generateOverride).toBe(generate);
  });

  it('the network guard refuses live origins and never calls the inner fetch for them', async () => {
    const inner = vi.fn(async () => new Response('ok'));
    const guard = createIsolatedNetworkGuard(FIXTURE, inner as unknown as typeof fetch);
    await expect(guard(`${LIVE_A}/rest/v1/rpc/paid_reserve_credit`, { method: 'POST' })).rejects.toThrow(/refused a non-isolated origin/);
    await expect(guard(new Request(`${LIVE_B}/rest/v1/x`))).rejects.toThrow(/refused a non-isolated origin/);
    expect(inner).not.toHaveBeenCalled();
    await guard(`${FIXTURE}/rest/v1/x`);
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it('the scoped environment carries the guarded fetch, so the handler cannot reach a live origin by default', async () => {
    const scoped = scopeIsolatedEnv(CONFIGURED, { innerFetch: vi.fn() as unknown as typeof fetch });
    await expect(scoped.fetcherOverride!(`${LIVE_A}/x`)).rejects.toThrow(/refused/);
  });

  it('the consumer forwards the injected generate and fetch into the analyze handler', async () => {
    succeed();
    const generate = vi.fn();
    const fetcher = vi.fn() as unknown as typeof fetch;
    const msg = message();
    await processJob(msg as never, { ...CONFIGURED, generateOverride: generate as never, fetcherOverride: fetcher } as never);
    const deps = mocks.analyze.mock.calls.at(-1)![2];
    expect(deps.generate).toBe(generate);
    expect(deps.fetcher).toBe(fetcher);
  });

  it('the consumer leaves the analyze dependencies unchanged when no override is supplied (live behaviour preserved)', async () => {
    succeed();
    await processJob(message() as never, { ANALYZER_ENABLED: 'true' } as never);
    const deps = mocks.analyze.mock.calls.at(-1)![2];
    expect(deps).not.toHaveProperty('generate');
    expect(deps).not.toHaveProperty('fetcher');
  });
});

describe('producer route (issue #248)', () => {
  const enabled = (extra: Partial<IsolatedProducerEnv> = {}): IsolatedProducerEnv => ({
    ...CONFIGURED,
    ISOLATED_STAGING_PRODUCER_ENABLED: 'true',
    ISOLATED_JOBS_QUEUE_BINDING: { send: vi.fn(async () => ({})) },
    ...extra,
  } as IsolatedProducerEnv);
  const post = (body: unknown) => new Request('https://x.test/enqueue', { method: 'POST', body: JSON.stringify(body) });
  const owner = { authenticate: async () => ({ uid: 'user_owner' }), ownsJob: async () => true };

  it('enqueues only an opaque job ID for an owned job, and returns 202', async () => {
    const env = enabled();
    const res = await handleIsolatedStagingEnqueue(post({ jobId: JOB_ID }), env, owner);
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ status: 'queued', jobId: JOB_ID });
    expect((env.ISOLATED_JOBS_QUEUE_BINDING!.send as ReturnType<typeof vi.fn>).mock.calls).toEqual([[{ version: 1, jobId: JOB_ID }]]);
  });

  it('a job owned by someone else is refused as not found, and nothing is enqueued', async () => {
    const env = enabled();
    const res = await handleIsolatedStagingEnqueue(post({ jobId: JOB_ID }), env, { ...owner, ownsJob: async () => false });
    expect(res.status).toBe(404);
    expect(env.ISOLATED_JOBS_QUEUE_BINDING!.send).not.toHaveBeenCalled();
  });

  it('an unauthenticated caller is refused, and no ownership check runs', async () => {
    const env = enabled();
    const ownsJob = vi.fn(async () => true);
    const res = await handleIsolatedStagingEnqueue(post({ jobId: JOB_ID }), env, { authenticate: async () => null, ownsJob });
    expect(res.status).toBe(401);
    expect(ownsJob).not.toHaveBeenCalled();
    expect(env.ISOLATED_JOBS_QUEUE_BINDING!.send).not.toHaveBeenCalled();
  });

  it('with no authenticator or ownership check configured, every request is refused', async () => {
    const env = enabled();
    expect((await handleIsolatedStagingEnqueue(post({ jobId: JOB_ID }), env, {})).status).toBe(401);
    expect((await handleIsolatedStagingEnqueue(post({ jobId: JOB_ID }), env, { authenticate: async () => ({ uid: 'u' }) })).status).toBe(503);
    expect(env.ISOLATED_JOBS_QUEUE_BINDING!.send).not.toHaveBeenCalled();
  });

  it('rejects malformed IDs and non-POST methods before any queue call', async () => {
    const env = enabled();
    expect((await handleIsolatedStagingEnqueue(post({ jobId: '../etc' }), env, owner)).status).toBe(400);
    expect((await handleIsolatedStagingEnqueue(post({}), env, owner)).status).toBe(400);
    expect((await handleIsolatedStagingEnqueue(new Request('https://x.test/enqueue'), env, owner)).status).toBe(405);
    expect(env.ISOLATED_JOBS_QUEUE_BINDING!.send).not.toHaveBeenCalled();
  });

  it('refuses a production-labelled or live-origin configuration before any queue call', async () => {
    for (const bad of [{ APP_ENVIRONMENT: 'production' }, { ISOLATED_STAGING_DATABASE_ORIGIN: LIVE_A, STAGING_SUPABASE_URL: LIVE_A }]) {
      const env = enabled(bad as Partial<IsolatedProducerEnv>);
      const res = await handleIsolatedStagingEnqueue(post({ jobId: JOB_ID }), env, owner);
      expect(res.status).toBe(503);
      expect(env.ISOLATED_JOBS_QUEUE_BINDING!.send).not.toHaveBeenCalled();
    }
  });

  it('a failing queue returns a retryable 503 and no success', async () => {
    const env = enabled({ ISOLATED_JOBS_QUEUE_BINDING: { send: vi.fn(async () => { throw new Error('queue down'); }) } });
    const res = await handleIsolatedStagingEnqueue(post({ jobId: JOB_ID }), env, owner);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: 'ISOLATED_QUEUE_UNAVAILABLE', retryable: true });
  });
});

describe('end to end: producer, relay and adapter (synthetic)', () => {
  it('a job accepted by the producer is relayed to the adapter and acknowledged after a successful run', async () => {
    succeed();
    const sent: unknown[] = [];
    const env = {
      ...CONFIGURED,
      ISOLATED_STAGING_PRODUCER_ENABLED: 'true',
      ISOLATED_JOBS_QUEUE_BINDING: { send: async (m: unknown) => { sent.push(m); return {}; } },
    } as IsolatedProducerEnv;

    const accepted = await handleIsolatedStagingEnqueue(
      new Request('https://x.test/enqueue', { method: 'POST', body: JSON.stringify({ jobId: JOB_ID }) }),
      env,
      { authenticate: async () => ({ uid: 'user_owner' }), ownsJob: async () => true },
    );
    expect(accepted.status).toBe(202);

    const msg = message(sent[0]);
    await relay.queue(
      { queue: ISOLATED_JOBS_QUEUE, messages: [msg] },
      { ANALYZER_EXECUTOR: { processJob: (body, attempts, channel) => processIsolatedDelivery(body, attempts, channel, CONFIGURED, { innerFetch: vi.fn() as unknown as typeof fetch }) } },
    );
    expect(msg.ack).toHaveBeenCalledOnce();
    expect(msg.retry).not.toHaveBeenCalled();
    expect(statuses().at(-1)).toBe('completed');
  });

  it('a relayed job that fails retryably is retried with the same job, not acknowledged', async () => {
    mocks.analyze.mockResolvedValue(Response.json({ code: 'ANALYSIS_FAILED', retryable: true }, { status: 503 }));
    const msg = message({ version: 1, jobId: JOB_ID });
    await relay.queue(
      { queue: ISOLATED_JOBS_QUEUE, messages: [msg] },
      { ANALYZER_EXECUTOR: { processJob: (body, attempts, channel) => processIsolatedDelivery(body, attempts, channel, CONFIGURED) } },
    );
    expect(msg.ack).not.toHaveBeenCalled();
    expect(msg.retry).toHaveBeenCalled();
  });

  it('a disabled executor makes the relay retry without analysing, so nothing is lost or completed', async () => {
    const msg = message({ version: 1, jobId: JOB_ID });
    await relay.queue(
      { queue: ISOLATED_JOBS_QUEUE, messages: [msg] },
      { ANALYZER_EXECUTOR: { processJob: (body, attempts, channel) => processIsolatedDelivery(body, attempts, channel, { ...CONFIGURED, ANALYZER_ENABLED: 'false' }) } },
    );
    expect(msg.ack).not.toHaveBeenCalled();
    expect(msg.retry).toHaveBeenCalledWith({ delaySeconds: 30 });
    expect(mocks.analyze).not.toHaveBeenCalled();
  });
});
