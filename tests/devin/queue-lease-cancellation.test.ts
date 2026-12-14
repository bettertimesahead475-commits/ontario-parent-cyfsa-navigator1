import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  claim: vi.fn(), read: vi.fn(), update: vi.fn(), loadReport: vi.fn(),
  saveReport: vi.fn(), saveState: vi.fn(), finalize: vi.fn(), release: vi.fn(),
}));
vi.mock('../../functions/api/_durable-analysis-jobs', async (original) => ({
  ...await original<object>(),
  claimDurableJob: mocks.claim, readDurableJob: mocks.read, updateDurableJob: mocks.update,
  loadDurableInput: async () => ({ documentText: 'Synthetic case note for testing queue leases.' }),
  loadPersistedReport: mocks.loadReport,
}));
vi.mock('../../functions/api/_analysis-jobs', async (original) => ({
  ...await original<object>(), saveCompletedJob: mocks.saveReport, saveJobState: mocks.saveState,
}));
vi.mock('../../functions/api/_paid-credit-lifecycle', () => ({
  finalizePaidReservation: mocks.finalize, releasePaidReservation: mocks.release,
}));

import { LEASE_HEARTBEAT_MS, processJob } from '../../workers/analyzer-queue-consumer';

const jobId = 'job_lease_cancel_123';
const job = {
  job_id: jobId, input_key: 'synthetic', owner_uid: 'synthetic', mode: 'fast',
  reservation_id: 'synthetic', session_id: 'synthetic', owner_bypass: false,
};
const message = (attempts = 1) => ({ body: { version: 1, jobId }, attempts, ack: vi.fn(), retry: vi.fn() });
const response = () => Response.json({
  content: [{ type: 'text', text: JSON.stringify({
    fileSummary: 'This synthetic report was produced to verify queue lease cancellation.',
    redFlags: [], chronology: [], whatToVerify: ['Fixture'], whatToAskALawyer: ['Fixture'],
    whatIsMissing: ['Fixture'], lawyerCaseBrief: ['Fixture'],
  }) }],
  usage: { input_tokens: 10, output_tokens: 10 }, stop_reason: 'end_turn',
});

const blockedFetch = vi.fn(() => { throw new Error('Unexpected network'); });
beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  vi.stubGlobal('fetch', blockedFetch);
  let report: unknown = null;
  mocks.saveReport.mockImplementation(async (_env, record) => { report = record.report; return true; });
  mocks.loadReport.mockImplementation(async () => report);
  mocks.finalize.mockResolvedValue({ status: 'consumed' });
});
afterEach(() => {
  try { expect(blockedFetch).not.toHaveBeenCalled(); }
  finally { vi.useRealTimers(); vi.unstubAllGlobals(); }
});

function ledger() {
  let row = { ...job, status: 'queued', worker_token: '', attempt_count: 0 };
  let expiry = 0;
  mocks.claim.mockImplementation(async (_env, _id, token, seconds) => {
    if (row.status !== 'queued' && !(row.status === 'running' && expiry < Date.now())) return null;
    row = { ...row, status: 'running', worker_token: token, attempt_count: row.attempt_count + 1 };
    expiry = Date.now() + seconds * 1000;
    return row;
  });
  mocks.read.mockImplementation(async () => ({ ...row, lease_expires_at: new Date(expiry).toISOString() }));
  mocks.update.mockImplementation(async (_env, write) => {
    if (row.status !== 'running' || write.workerToken !== row.worker_token) return false;
    row = { ...row, status: write.status };
    expiry = Date.now() + 240_000;
    return true;
  });
  return { expire: () => { expiry = Date.now() - 1; } };
}

function provider() {
  const pending: ((result: Response) => void)[] = [];
  const abort = vi.fn();
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    expect(url).toBe('https://provider.example.test/messages');
    const signal = init?.signal;
    return new Promise<Response>((resolve, reject) => {
      signal?.addEventListener('abort', () => { abort(signal.reason); reject(signal.reason); }, { once: true });
      pending.push(resolve);
    });
  });
  return {
    abort, fetcher, finish: (fail = false) => pending.splice(0).forEach(resolve => resolve(fail ? new Response(null, { status: 503 }) : response())),
    env: {
      ANALYZER_ENABLED: 'true', FIREBASE_PROJECT_ID: 'synthetic', ANTHROPIC_API_KEY: 'synthetic',
      ANTHROPIC_API_URL: 'https://provider.example.test/messages', fetcherOverride: fetcher,
    },
  };
}

it('aborts the stale provider requests after takeover without retries, saves or credit changes from A', async () => {
  const state = ledger();
  const a = provider();
  const b = provider();
  const first = message();
  const second = message(2);
  const runA = processJob(first, a.env);
  await vi.advanceTimersByTimeAsync(0);
  expect(a.fetcher).toHaveBeenCalledTimes(4);
  state.expire();
  const runB = processJob(second, b.env);
  await vi.advanceTimersByTimeAsync(0);
  expect(b.fetcher).toHaveBeenCalledTimes(4);
  await vi.advanceTimersByTimeAsync(LEASE_HEARTBEAT_MS);
  expect.soft(a.abort).toHaveBeenCalledTimes(4);
  if (!a.abort.mock.calls.length) {
    // Let the old implementation's attempts finish and count what it sends without a fence.
    a.finish(true);
    await vi.advanceTimersByTimeAsync(3000);
    a.finish();
  }
  await vi.advanceTimersByTimeAsync(2000);
  expect(a.fetcher).toHaveBeenCalledTimes(4);
  await runA;
  expect(a.abort.mock.calls.map(([reason]) => reason)).toEqual(Array(4).fill(expect.objectContaining({ code: 'JOB_LEASE_LOST', retryable: true })));
  expect(first.retry).toHaveBeenCalledOnce();
  expect(first.ack).not.toHaveBeenCalled();
  expect(mocks.saveState).not.toHaveBeenCalled();
  expect(mocks.saveReport).not.toHaveBeenCalled();
  expect(mocks.finalize).not.toHaveBeenCalled();
  expect(mocks.release).not.toHaveBeenCalled();

  b.finish();
  await runB;
  expect(b.fetcher).toHaveBeenCalledTimes(4);
  expect(b.abort).not.toHaveBeenCalled();
  expect(second.ack).toHaveBeenCalledOnce();
  expect(mocks.saveReport).toHaveBeenCalledOnce();
  expect(mocks.finalize).toHaveBeenCalledOnce();
  expect(mocks.release).not.toHaveBeenCalled();
});

it('cancels pending generation at the queued pipeline hard deadline and retries without saving', async () => {
  ledger();
  const healthy = provider();
  const generateOverride = vi.fn(async (params: { signal?: AbortSignal }) => new Promise<never>((_, reject) => {
    params.signal?.addEventListener('abort', () => reject(params.signal?.reason), { once: true });
  }));
  const delivery = message();
  const run = processJob(delivery, { ...healthy.env, generateOverride, QUICK_ANALYSIS_BUDGET_MS: '20000' });
  await vi.advanceTimersByTimeAsync(25_000);
  await run;
  expect(generateOverride).toHaveBeenCalledTimes(4);
  for (const [params] of generateOverride.mock.calls) {
    expect(params.signal?.reason).toMatchObject({ code: 'ANALYSIS_TIMED_OUT', retryable: true });
  }
  expect(delivery.retry).toHaveBeenCalledOnce();
  expect(mocks.saveReport).not.toHaveBeenCalled();
  expect(mocks.finalize).not.toHaveBeenCalled();
  expect(mocks.release).not.toHaveBeenCalled();
});

it('renews an uncontended claim and saves and finalizes its four calls without aborting', async () => {
  ledger();
  const healthy = provider();
  const delivery = message();
  const run = processJob(delivery, healthy.env);
  await vi.advanceTimersByTimeAsync(LEASE_HEARTBEAT_MS);
  healthy.finish();
  await run;
  expect(healthy.fetcher).toHaveBeenCalledTimes(4);
  expect(healthy.abort).not.toHaveBeenCalled();
  expect(delivery.ack).toHaveBeenCalledOnce();
  expect(delivery.retry).not.toHaveBeenCalled();
  expect(mocks.saveReport).toHaveBeenCalledOnce();
  expect(mocks.finalize).toHaveBeenCalledOnce();
  expect(mocks.release).not.toHaveBeenCalled();
});
