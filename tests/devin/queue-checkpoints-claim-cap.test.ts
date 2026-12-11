import { beforeEach, describe, expect, it, vi } from 'vitest';

const H = vi.hoisted(() => ({
  impl: null as null | ((req: Request, env: any, deps: any) => Promise<Response>),
  token: '',
  job: null as any,
  handlerCalls: [] as any[],
  probe: null as any,
}));

vi.mock('../../functions/api/analyze', () => ({
  handleAnalyzeRequest: (req: Request, env: any, deps: any) => {
    H.handlerCalls.push(deps);
    return H.impl!(req, env, deps);
  },
}));
vi.mock('../../functions/api/_durable-analysis-jobs', () => ({
  claimDurableJob: vi.fn(async (_env: unknown, _id: string, token: string) => { H.token = token; return H.job; }),
  readDurableJob: vi.fn(async () => H.job),
  loadDurableInput: vi.fn(async () => ({ documentText: 'Synthetic document text for policy tests.', fileName: 'synthetic.txt' })),
  loadPersistedReport: vi.fn(async () => null),
  updateDurableJob: vi.fn(async () => true),
  completeRecoveredJob: vi.fn(async () => true),
  failDeadLetterJob: vi.fn(async () => null),
  requeueFromDeadLetter: vi.fn(async () => false),
  rpc: vi.fn(),
  getDurableObject: vi.fn(),
  putDurableObjectOnce: vi.fn(),
  saveDurableInput: vi.fn(),
}));
vi.mock('../../functions/api/_staging-credit-rpc', () => ({ createStagingCreditRpc: vi.fn(() => ({})) }));
vi.mock('../../functions/api/_free-credit-lifecycle', () => ({
  finalizeFreeScan: vi.fn(async () => ({ status: 'consumed' })),
  releaseFreeScan: vi.fn(async () => ({ status: 'released' })),
}));
vi.mock('../../functions/api/_paid-credit-lifecycle', () => ({
  finalizePaidReservation: vi.fn(async () => ({ status: 'consumed' })),
  releasePaidReservation: vi.fn(async () => ({ status: 'released' })),
}));

import { processJob, maxJobClaims, DEFAULT_MAX_JOB_CLAIMS } from '../../workers/analyzer-queue-consumer';
import { createMemoryCheckpointStore } from '../../functions/api/_job-checkpoints';
import { updateDurableJob, loadPersistedReport } from '../../functions/api/_durable-analysis-jobs';
import { releaseFreeScan } from '../../functions/api/_free-credit-lifecycle';

const JOB_ID = 'job_capckpt_0001';
const ok = async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
const failWith = (status: number, code: string, retryable: boolean) => async () =>
  new Response(JSON.stringify({ code, retryable }), { status, headers: { 'Content-Type': 'application/json' } });
const message = () => ({ body: { version: 1, jobId: JOB_ID }, attempts: 1, ack: vi.fn(), retry: vi.fn() });
const writes = () => (updateDurableJob as unknown as ReturnType<typeof vi.fn>).mock.calls.map((c: any[]) => c[1]);

beforeEach(() => {
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  H.handlerCalls = [];
  (updateDurableJob as unknown as ReturnType<typeof vi.fn>).mockClear();
  (releaseFreeScan as unknown as ReturnType<typeof vi.fn>).mockClear();
  (loadPersistedReport as unknown as ReturnType<typeof vi.fn>).mockImplementation(async () => null);
  H.job = { job_id: JOB_ID, owner_uid: 'owner-1', mode: 'full', status: 'queued', input_key: 'inputs/x.json', session_id: null, reservation_id: 'res_1', owner_bypass: false, attempt_count: 1 };
});

describe('stage checkpoints without the usage ledger (ANALYZER_JOB_CHECKPOINTS=on)', () => {
  it('passes a checkpoint bundle and no ledger; a saved stage is loaded by the next delivery', async () => {
    const checkpointStore = createMemoryCheckpointStore();
    const env = { ANALYZER_JOB_CHECKPOINTS: 'on', checkpointStore } as any;
    H.impl = async (_req, _env, deps) => {
      await deps.trustedJob.checkpoints.save('thresholds', { thresholds: ['x'] }, 'v1');
      return failWith(503, 'AI_PROVIDER_TEMPORARILY_UNAVAILABLE', true)();
    };
    const first = message();
    await processJob(first as any, env);
    expect(first.retry).toHaveBeenCalledTimes(1);
    expect(H.handlerCalls[0].trustedJob.ledger).toBeUndefined();

    H.job = { ...H.job, attempt_count: 2 };
    let loaded: unknown;
    H.impl = async (_req, _env, deps) => {
      loaded = await deps.trustedJob.checkpoints.load(['thresholds', 'chronology'], 'v1');
      return ok();
    };
    (loadPersistedReport as unknown as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => null).mockImplementationOnce(async () => ({ report: true }));
    await processJob(message() as any, env);
    expect(loaded).toEqual({ thresholds: { thresholds: ['x'] } });
  });

  it('a checkpoint from another analyzer version is not reused', async () => {
    const checkpointStore = createMemoryCheckpointStore();
    await checkpointStore.save(JOB_ID, 'thresholds', { version: 'old', value: { thresholds: [] } });
    const env = { ANALYZER_JOB_CHECKPOINTS: 'on', checkpointStore } as any;
    let loaded: unknown;
    H.impl = async (_req, _env, deps) => { loaded = await deps.trustedJob.checkpoints.load(['thresholds'], 'new'); return failWith(422, 'X', false)(); };
    await processJob(message() as any, env);
    expect(loaded).toEqual({});
  });

  it('with both flags unset there are no checkpoints (previous behaviour)', async () => {
    H.impl = failWith(422, 'X', false);
    await processJob(message() as any, {} as any);
    expect(H.handlerCalls[0].trustedJob.checkpoints).toBeUndefined();
  });

  it.each([['full', 3], ['fast', 1]] as const)('bounds checkpoint reads in %s mode to %i in flight', async (mode, expectedPeak) => {
    H.job = { ...H.job, mode };
    let inFlight = 0;
    let peak = 0;
    const load = vi.fn(async () => {
      peak = Math.max(peak, ++inFlight);
      await Promise.resolve();
      inFlight--;
      return null;
    });
    H.impl = async (_req, _env, deps) => {
      await deps.trustedJob.checkpoints.load(['thresholds', 'chronology', 'overview', 'guidance'], 'v1');
      return failWith(422, 'X', false)();
    };
    await processJob(message() as any, { ANALYZER_JOB_CHECKPOINTS: 'on', checkpointStore: { load, save: vi.fn() } });
    expect(load).toHaveBeenCalledTimes(4);
    expect(peak).toBe(expectedPeak);
  });
});

describe('hard cap on runs per job', () => {
  it('defaults to 4 and accepts only 1..6', () => {
    expect(DEFAULT_MAX_JOB_CLAIMS).toBe(4);
    expect(maxJobClaims({} as any)).toBe(4);
    expect(maxJobClaims({ ANALYZER_MAX_JOB_CLAIMS: '3' } as any)).toBe(3);
    for (const bad of ['0', '7', 'x', '2.5', '']) expect(maxJobClaims({ ANALYZER_MAX_JOB_CLAIMS: bad } as any)).toBe(4);
  });

  it('the run at the cap still executes', async () => {
    H.job = { ...H.job, attempt_count: 4 };
    H.impl = failWith(503, 'AI_PROVIDER_TEMPORARILY_UNAVAILABLE', true);
    await processJob(message() as any, {} as any);
    expect(H.handlerCalls).toHaveLength(1);
  });

  it('a claim past the cap starts no provider work, fails the job terminally and returns the credit', async () => {
    H.job = { ...H.job, attempt_count: 5 };
    H.impl = failWith(500, 'SHOULD_NOT_RUN', false);
    const m = message();
    await processJob(m as any, {} as any);
    expect(H.handlerCalls).toHaveLength(0);
    expect(m.ack).toHaveBeenCalledTimes(1);
    expect(m.retry).not.toHaveBeenCalled();
    const failed = writes().filter((w) => w?.status === 'failed');
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ errorCode: 'ANALYZER_RETRIES_EXHAUSTED', retryable: false });
    expect(releaseFreeScan).toHaveBeenCalledTimes(1);
  });

  it('a persisted report is still delivered past the cap', async () => {
    H.job = { ...H.job, attempt_count: 7 };
    (loadPersistedReport as unknown as ReturnType<typeof vi.fn>).mockImplementation(async () => ({ report: true }));
    const m = message();
    await processJob(m as any, {} as any);
    expect(H.handlerCalls).toHaveLength(0);
    expect(writes().some((w) => w?.status === 'completed')).toBe(true);
    expect(m.ack).toHaveBeenCalledTimes(1);
  });
});
