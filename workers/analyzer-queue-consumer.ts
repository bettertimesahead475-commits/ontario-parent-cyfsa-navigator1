import { handleAnalyzeRequest, type AnalyzeDependencies, type AnalyzerEnv } from '../functions/api/analyze';
import { AnalyzerError } from '../api/services/analyzerErrors';
import {
  claimDurableJob,
  completeRecoveredJob,
  failDeadLetterJob,
  loadDurableInput,
  loadPersistedReport,
  readDurableJob,
  requeueFromDeadLetter,
  updateDurableJob,
  type DurableJobRecord,
  type AnalyzerQueueBinding,
} from '../functions/api/_durable-analysis-jobs';
import { createAnalyzerQueueMessage, parseAnalyzerQueueMessage } from '../functions/api/_analyzer-queue-contract';
import { createStagingCreditRpc } from '../functions/api/_staging-credit-rpc';
import { finalizeFreeReservation, freeAttemptKey, releaseFreeReservation, spendLimit, takeCapUnit } from '../functions/api/_free-trial';
import { finalizePaidReservation, releasePaidReservation } from '../functions/api/_paid-credit-lifecycle';
import { createRpcLedgerStore, mutateLedger, JOB_LIMITS, type LedgerStore } from '../functions/api/_job-usage-ledger';
import type { JobBudgetContext } from '../functions/api/_job-budget-generate';
import { createDurableCheckpointStore, loadCheckpoints, checkpointDigest, type CheckpointStore } from '../functions/api/_job-checkpoints';
import { classifyFailure, emptyLedger, mayRedeliver, recordCheckpoint, startDelivery } from '../shared/analysisBudget';

interface QueueMessageLike {
  body: unknown;
  attempts: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

interface QueueBatchLike {
  queue: string;
  messages: QueueMessageLike[];
}

export interface ConsumerEnv extends AnalyzerEnv {
  ANALYZER_JOBS_QUEUE_NAME?: string;
  ANALYZER_JOBS_DLQ_NAME?: string;
  ANALYZER_JOBS_REQUEUE?: AnalyzerQueueBinding;
  /** 'on' enables the per-job usage ledger, stage checkpoints and failure-class redelivery. Unset: the previous behaviour. */
  ANALYZER_JOB_LEDGER?: string;
  /** 'on' saves and reuses stage checkpoints without the usage ledger (storage only, no migration). The ledger implies it. */
  ANALYZER_JOB_CHECKPOINTS?: string;
  /** Hard cap on runs (claims) of one job, with or without the ledger. Default 4. */
  ANALYZER_MAX_JOB_CLAIMS?: string;
  /** Injected stores (tests). Production uses the RPC ledger and the durable checkpoint bucket. */
  ledgerStore?: LedgerStore;
  checkpointStore?: CheckpointStore;
  /**
   * Issue #248: injected model and network functions for the isolated staging path. Object-valued, so an environment
   * string cannot set them. Unset, the call below is identical to the previous behaviour.
   */
  generateOverride?: NonNullable<AnalyzeDependencies['generate']>;
  fetcherOverride?: typeof fetch;
}

export const DEFAULT_MAX_JOB_CLAIMS = 4;
export function maxJobClaims(env: ConsumerEnv): number {
  const n = Number(env.ANALYZER_MAX_JOB_CLAIMS);
  return Number.isInteger(n) && n >= 1 && n <= 6 ? n : DEFAULT_MAX_JOB_CLAIMS;
}

function ledgerEnabled(env: ConsumerEnv): boolean {
  return env.ANALYZER_JOB_LEDGER === 'on';
}

/**
 * Whether a failed delivery may be redelivered. Without the ledger, the old rule applies (retryable means redeliver).
 * With it, the failure class and the job's cumulative state decide. If the ledger cannot be read, redeliver: that is
 * the infrastructure outcome, and the ledger still bounds the next attempt.
 */
async function shouldRedeliver(env: ConsumerEnv, job: DurableJobRecord, code: string, retryable: boolean): Promise<boolean> {
  if (!ledgerEnabled(env)) return retryable;
  try {
    const store = env.ledgerStore ?? createRpcLedgerStore(env);
    const state = (await store.read(job.job_id)) ?? emptyLedger(job.job_id);
    return mayRedeliver(classifyFailure(code, retryable), state, JOB_LIMITS[job.mode]);
  } catch {
    return true;
  }
}

const RETRY_BASE_SECONDS = 20;
const RETRY_MAX_SECONDS = 900;
const retryDelay = (attempts: number): number => Math.min(RETRY_MAX_SECONDS, RETRY_BASE_SECONDS * 2 ** Math.min(10, Math.max(0, attempts - 1)));

// The claim lease is 240 s and each running write extends it to 4 minutes (analyzer_update_job). Progress is written only
// at stage boundaries, so one long section (or a retried section) can run longer than that without any write. A timer
// renews the lease while the analysis runs. Without it the lease expires mid-run, another delivery claims the job and a
// second analysis starts while the first is still running (duplicate provider work).
export const LEASE_HEARTBEAT_MS = 60_000;

export async function errorResponse(response: Response): Promise<{ code: string; error: string; retryable: boolean }> {
  const fallback = {
    code: 'ANALYSIS_FAILED',
    error: 'The analysis failed.',
    retryable: response.status === 408 || response.status === 422 || response.status === 429 || response.status >= 500,
  };
  try {
    const payload: unknown = await response.json();
    if (!payload || typeof payload !== 'object') return fallback;
    const data = payload as Record<string, unknown>;
    return {
      code: typeof data.code === 'string' ? data.code : fallback.code,
      // Never trust arbitrary upstream error text for durable user-visible status.
      error: fallback.error,
      retryable: typeof data.retryable === 'boolean' ? data.retryable : fallback.retryable,
    };
  } catch {
    return fallback;
  }
}

async function releaseReservation(env: ConsumerEnv, job: DurableJobRecord): Promise<void> {
  if (job.owner_bypass || !job.reservation_id) return;
  const rpc = createStagingCreditRpc(env);
  const released = job.session_id
    ? await releasePaidReservation(job.session_id, job.job_id, job.reservation_id, rpc)
    : await releaseFreeReservation(job.owner_uid, job.job_id, job.reservation_id, rpc);
  if (released.status === 'unavailable' || released.status === 'denied') {
    throw Object.assign(new Error('Credit release is not yet confirmed.'), { retryable: true, code: 'CREDIT_RELEASE_UNAVAILABLE' });
  }
}

/**
 * Charges the reservation for a delivered report. Returns true when the report may be delivered: the credit was
 * consumed, or it had already been returned to the customer ('released'/'missing': a reservation of a job that waited
 * longer than the 15-minute reservation TTL can be released by a later reservation in the same account). In that case
 * the saved report is delivered without charge; retrying could never succeed and would leave the job waiting forever.
 * Returns false only when the outcome is unknown (transient), so the delivery is retried.
 */
async function finalizeReservation(env: ConsumerEnv, job: DurableJobRecord): Promise<boolean> {
  if (job.owner_bypass) return true;
  const rpc = createStagingCreditRpc(env);
  const result = job.session_id
    ? await finalizePaidReservation(job.session_id, job.job_id, rpc)
    : await finalizeFreeReservation(job.owner_uid, job.job_id, job.reservation_id, rpc);
  if (result.status === 'consumed') return true;
  if (result.status === 'released' || result.status === 'missing') {
    console.warn('[ANALYZER_DELIVERED_UNCHARGED]', JSON.stringify({ jobId: job.job_id, paid: Boolean(job.session_id), reservation: result.status }));
    return true;
  }
  return false;
}

async function markPermanentFailure(env: ConsumerEnv, job: DurableJobRecord, workerToken: string, code: string, message: string): Promise<void> {
  if (!await updateDurableJob(env, { jobId: job.job_id, workerToken, status: 'failed', errorCode: code, errorMessage: message, retryable: false, progress: 100, stage: 'failed' })) {
    throw Object.assign(new Error('Failed job state could not be persisted.'), { retryable: true, code: 'JOB_STATE_PERSISTENCE_FAILED' });
  }
  await releaseReservation(env, job);
}

async function persistJobUpdate(env: ConsumerEnv, input: Parameters<typeof updateDurableJob>[1]): Promise<void> {
  if (!await updateDurableJob(env, input)) {
    throw Object.assign(new Error('Job state could not be persisted.'), { retryable: true, code: 'JOB_STATE_PERSISTENCE_FAILED' });
  }
}

async function processJob(message: QueueMessageLike, env: ConsumerEnv): Promise<void> {
  let parsed: ReturnType<typeof parseAnalyzerQueueMessage>;
  try { parsed = parseAnalyzerQueueMessage(message.body); }
  catch {
    console.error('[ANALYZER_QUEUE_INVALID_MESSAGE]');
    message.ack();
    return;
  }

  const token = crypto.randomUUID();
  let job: DurableJobRecord | null;
  try { job = await claimDurableJob(env, parsed.jobId, token, 240); }
  catch (error) {
    // Log only a stable error class/status; never job text, uid, URL, or keys.
    // A silent claim failure otherwise looks like a healthy Queue that never drains.
    const detail = error && typeof error === 'object'
      ? error as { name?: string; status?: number; retryable?: boolean }
      : {};
    console.error('[ANALYZER_CLAIM_FAILED]', JSON.stringify({
      errorClass: detail.name || 'unknown',
      httpStatus: typeof detail.status === 'number' ? detail.status : null,
      retryable: detail.retryable ?? true,
    }));
    message.retry({ delaySeconds: retryDelay(message.attempts) });
    return;
  }
  if (!job) {
    try {
      const current = await readDurableJob(env, parsed.jobId);
      if (!current || current.status === 'completed') { message.ack(); return; }
      if (current.status === 'failed') { await releaseReservation(env, current); message.ack(); return; }
      // A parallel delivery or an earlier Worker still owns the lease. Keep the delivery alive
      // until it finishes or its lease expires, instead of starting a second analysis.
      message.retry({ delaySeconds: Math.max(30, Math.min(240, retryDelay(message.attempts))) });
    } catch { message.retry({ delaySeconds: retryDelay(message.attempts) }); }
    return;
  }

  // Metadata only (no job ID, uid or text): with the outcome lines below, a claim with no outcome identifies a Worker that was stopped.
  console.info('[ANALYZER_JOB_CLAIMED]', JSON.stringify({ mode: job.mode, jobAttempt: job.attempt_count ?? null, deliveryAttempt: message.attempts, paid: Boolean(job.session_id) }));

  const cancellation = new AbortController();
  const loseLease = (): AnalyzerError => {
    const error = new AnalyzerError('JOB_LEASE_LOST', 503, 'The analyzer job lease is no longer held by this Worker.', true);
    cancellation.abort(error);
    return error;
  };
  const renewOwnedLease = async (): Promise<void> => {
    cancellation.signal.throwIfAborted();
    if (!await updateDurableJob(env, { jobId: job.job_id, workerToken: token, status: 'running' })) throw loseLease();
    cancellation.signal.throwIfAborted();
  };
  try {
    const recoveredReport = await loadPersistedReport(env, job.job_id, fetch, job.owner_uid);
    if (recoveredReport) {
      await renewOwnedLease();
      if (!await finalizeReservation(env, job)) throw Object.assign(new Error('Credit finalization is not yet confirmed.'), { retryable: true, code: 'CREDIT_FINALIZATION_UNAVAILABLE' });
      await persistJobUpdate(env, { jobId: job.job_id, workerToken: token, status: 'completed', progress: 100, stage: 'complete' });
      message.ack();
      return;
    }

    // Hard cap on runs per job. Lease expiry and dead-letter requeues each start a claim, so without it a job that keeps
    // failing ran 7-8 times (incident req_1795899695912_wbtt59h9gu). Checked after report recovery, before any provider work.
    if (typeof job.attempt_count === 'number' && job.attempt_count > maxJobClaims(env)) {
      console.warn('[ANALYZER_CLAIM_CAP_REACHED]', JSON.stringify({ mode: job.mode, jobAttempt: job.attempt_count, cap: maxJobClaims(env) }));
      await markPermanentFailure(env, job, token, 'ANALYZER_RETRIES_EXHAUSTED', 'The analysis could not be completed after several attempts. Your document is safe and no credit was used. Please start it again.');
      message.ack();
      return;
    }

    // A redelivered free job is another provider run: it spends from the entitlement's lifetime run budget, so a
    // job that keeps failing transiently stops and returns the entitlement. An unreachable ledger defers to the
    // queue's own max_retries rather than failing a run that may still complete.
    // Counted by successful claims (attempt_count, incremented once per claim by analyzer_claim_job), not by Queue
    // deliveries: a claim failure or lease contention redelivers without a run, and a dead-letter requeue restarts
    // message.attempts at 1 while attempt_count keeps counting (independent review finding, 2026-11-28).
    const runNumber = typeof job.attempt_count === 'number' && job.attempt_count > 0 ? job.attempt_count : message.attempts;
    if (!job.session_id && !job.owner_bypass && runNumber > 1) {
      const runs = await takeCapUnit(freeAttemptKey(job.reservation_id, job.owner_uid), `${job.job_id.slice(0, 100)}_run_${runNumber}`, spendLimit(env, 'FREE_TRIAL_MAX_ATTEMPTS'), createStagingCreditRpc(env));
      if (runs === 'limit') {
        await markPermanentFailure(env, job, token, 'FREE_TRIAL_ATTEMPTS_EXHAUSTED', 'Your free analysis could not be completed after several attempts and has been returned to your account. Nothing was charged.');
        message.ack();
        return;
      }
    }

    const checkpointReadBatchSize = job.mode === 'full' ? 3 : 1;
    // Usage ledger: this delivery counts against the job's cumulative limits. A refused delivery starts no provider work.
    let jobBudget: JobBudgetContext | undefined;
    let checkpointBundle: { load: (stages: readonly string[], version: string) => Promise<Record<string, Record<string, unknown>>>; save: (stage: string, value: Record<string, unknown>, version: string) => Promise<void> } | undefined;
    if (ledgerEnabled(env)) {
      const ledger = env.ledgerStore ?? createRpcLedgerStore(env);
      const limits = JOB_LIMITS[job.mode];
      const started = await mutateLedger(ledger, job.job_id, token, (state) => startDelivery(state, Date.now(), limits));
      if (started.ok === false) {
        const lost = started.error === 'LEASE_LOST' || started.error === 'CONFLICT_EXHAUSTED';
        throw Object.assign(new Error('Job usage limit reached.'), {
          retryable: lost,
          code: lost ? 'JOB_LEASE_LOST' : started.error,
        });
      }
      jobBudget = { store: ledger, jobId: job.job_id, workerToken: token, limits };
      const checkpointStore = env.checkpointStore ?? createDurableCheckpointStore(env);
      checkpointBundle = {
        load: async (stages, version) => loadCheckpoints(checkpointStore, job.job_id, stages, version, checkpointReadBatchSize),
        save: async (stage, value, version) => {
          await checkpointStore.save(job.job_id, stage, { version, value });
          await mutateLedger(ledger, job.job_id, token, (state) => ({ ok: true as const, state: recordCheckpoint(state, stage, checkpointDigest(value)) }));
        },
      };
    } else if (env.ANALYZER_JOB_CHECKPOINTS === 'on') {
      const checkpointStore = env.checkpointStore ?? createDurableCheckpointStore(env);
      checkpointBundle = {
        load: async (stages, version) => loadCheckpoints(checkpointStore, job.job_id, stages, version, checkpointReadBatchSize),
        save: async (stage, value, version) => { await checkpointStore.save(job.job_id, stage, { version, value }); },
      };
    }

    const input = await loadDurableInput(env, job.input_key);
    const request = new Request('https://analyzer-queue.internal/api/analyze', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Analysis-Id': job.job_id, Accept: 'application/json' },
      body: JSON.stringify({ documentText: input.documentText, documentName: input.fileName, mode: job.mode, stream: false, analysisId: job.job_id }),
    });
    const jobId = job.job_id;
    let lastStage = 'reviewing_evidence';
    let lastProgress = 35;
    let renewing = false;
    let heartbeat: ReturnType<typeof setInterval> | null = null;
    const stopHeartbeat = (): void => {
      if (heartbeat !== null) clearInterval(heartbeat);
      heartbeat = null;
    };
    const renewLease = async (): Promise<void> => {
      if (renewing || heartbeat === null) return;
      renewing = true;
      try {
        const owned = await updateDurableJob(env, { jobId, workerToken: token, status: 'running', stage: lastStage, progress: lastProgress });
        if (!owned) {
          stopHeartbeat();
          loseLease();
          console.warn('[ANALYZER_LEASE_LOST]', JSON.stringify({ stage: lastStage, deliveryAttempt: message.attempts }));
        }
      } catch (error) {
        // A transient ledger failure is retried by the next tick (the lease has about three minutes of margin).
        console.warn('[ANALYZER_HEARTBEAT_FAILED]', JSON.stringify({ stage: lastStage, errorClass: error instanceof Error ? error.name : 'unknown', deliveryAttempt: message.attempts }));
      } finally {
        renewing = false;
      }
    };
    heartbeat = setInterval(() => { void renewLease(); }, LEASE_HEARTBEAT_MS);
    let response: Response;
    try {
      response = await handleAnalyzeRequest(request, env, {
        ...(env.generateOverride ? { generate: env.generateOverride } : {}),
        ...(env.fetcherOverride ? { fetcher: env.fetcherOverride } : {}),
        trustedJob: {
          ...job,
          workerToken: token,
          cancellation,
          ...(jobBudget ? { ledger: jobBudget } : {}),
          ...(checkpointBundle ? { checkpoints: checkpointBundle as never } : {}),
          // A progress write is a heartbeat. A transient ledger failure must not abandon a healthy run (the
          // completed write still requires this token); a write that matched no row means the lease is lost.
          onProgress: async (stage, progress) => {
            cancellation.signal.throwIfAborted();
            lastStage = stage;
            lastProgress = progress;
            let owned: boolean;
            try {
              owned = await updateDurableJob(env, { jobId, workerToken: token, status: 'running', stage, progress });
            } catch (error) {
              console.warn('[ANALYZER_PROGRESS_WRITE_FAILED]', JSON.stringify({ stage, errorClass: error instanceof Error ? error.name : 'unknown', deliveryAttempt: message.attempts }));
              return;
            }
            if (!owned) throw loseLease();
            cancellation.signal.throwIfAborted();
          },
          // Reads the job row and requires this Worker's token and a running state. A read failure is not treated as
          // ownership: it throws, and the analysis is retried rather than saved.
          assertLeaseHeld: async (): Promise<void> => {
            cancellation.signal.throwIfAborted();
            const current = await readDurableJob(env, jobId);
            if (!current || current.status !== 'running' || current.worker_token !== token) {
              console.warn('[ANALYZER_LEASE_LOST]', JSON.stringify({ stage: 'persist', deliveryAttempt: message.attempts }));
              throw loseLease();
            }
            await renewOwnedLease();
          },
        },
      });
    } finally {
      stopHeartbeat();
    }
    if (cancellation.signal.reason?.code === 'JOB_LEASE_LOST') throw cancellation.signal.reason;
    if (!response.ok) {
      const failure = await errorResponse(response);
      if (await shouldRedeliver(env, job, failure.code, failure.retryable)) {
        const delaySeconds = retryDelay(message.attempts);
        console.warn('[ANALYZER_JOB_RETRY_SCHEDULED]', JSON.stringify({ code: failure.code, httpStatus: response.status, mode: job.mode, jobAttempt: job.attempt_count ?? null, deliveryAttempt: message.attempts, delaySeconds }));
        await persistJobUpdate(env, { jobId: job.job_id, workerToken: token, status: 'queued', errorCode: failure.code, errorMessage: failure.error, retryable: true });
        message.retry({ delaySeconds });
      } else {
        await markPermanentFailure(env, job, token, failure.code, failure.error);
        message.ack();
      }
      return;
    }

    // The shared handler has durably stored the complete report, but deferred credit finalization.
    // Re-delivery after a crash detects that report above and only repeats the idempotent finalizer.
    if (!await loadPersistedReport(env, job.job_id, fetch, job.owner_uid)) throw Object.assign(new Error('Completed report was not persisted.'), { retryable: true, code: 'ANALYSIS_PERSISTENCE_FAILED' });
    await renewOwnedLease();
    if (!await finalizeReservation(env, job)) throw Object.assign(new Error('Credit finalization is not yet confirmed.'), { retryable: true, code: 'CREDIT_FINALIZATION_UNAVAILABLE' });
    await persistJobUpdate(env, { jobId: job.job_id, workerToken: token, status: 'completed', progress: 100, stage: 'complete' });
    message.ack();
  } catch (error) {
    const retryable = !(error && typeof error === 'object' && 'retryable' in error && (error as { retryable: unknown }).retryable === false);
    const code = error && typeof error === 'object' && 'code' in error ? String((error as { code: unknown }).code) : 'ANALYZER_QUEUE_FAILURE';
    // Previously silent. Class, code, storage status and attempt only: no job text, uid, URL or keys.
    console.error('[ANALYZER_JOB_FAILED]', JSON.stringify({
      code,
      errorClass: error instanceof Error ? error.name : 'unknown',
      storageStatus: error && typeof error === 'object' && 'status' in error && typeof (error as { status: unknown }).status === 'number' ? (error as { status: number }).status : null,
      retryable,
      deliveryAttempt: message.attempts,
    }));
    if (code === 'JOB_LEASE_LOST') {
      message.retry({ delaySeconds: retryDelay(message.attempts) });
      return;
    }
    const redeliver = retryable && await shouldRedeliver(env, job, code, retryable);
    const safeMessage = redeliver
      ? 'The analysis could not be completed. The worker will retry it when possible.'
      : 'The analysis could not be completed. Your document is safe and no credit was used. Please start it again.';
    try {
      if (redeliver) {
        await persistJobUpdate(env, { jobId: job.job_id, workerToken: token, status: 'queued', errorCode: code, errorMessage: safeMessage, retryable: true });
        message.retry({ delaySeconds: retryDelay(message.attempts) });
      } else {
        await markPermanentFailure(env, job, token, code, safeMessage);
        message.ack();
      }
    } catch {
      // Leave the message unacknowledged. Cloudflare redelivers it, and the database claim lease
      // prevents a concurrent run until the prior worker has stopped or its lease expires.
      message.retry({ delaySeconds: retryDelay(message.attempts) });
    }
  }
}

async function processDeadLetter(message: QueueMessageLike, env: ConsumerEnv): Promise<void> {
  // Poison messages have no valid job ID to recover. Retrying them indefinitely
  // would block the DLQ and generate repeated invocations without useful work.
  let jobId: string;
  try {
    jobId = parseAnalyzerQueueMessage(message.body).jobId;
  } catch {
    console.error('[ANALYZER_DLQ_INVALID_MESSAGE]');
    message.ack();
    return;
  }
  try {
    const current = await readDurableJob(env, jobId);
    if (!current) { message.ack(); return; }
    if (current.status === 'completed') { message.ack(); return; }
    if (current.status === 'failed') { await releaseReservation(env, current); message.ack(); return; }
    const report = await loadPersistedReport(env, jobId, fetch, current.owner_uid);
    if (report) {
      if (!await finalizeReservation(env, current)) {
        throw new Error('Persisted report credit finalization is not yet confirmed.');
      }
      if (await completeRecoveredJob(env, jobId)) {
        message.ack();
        return;
      }
      // A second Worker can complete the same persisted report between our
      // read and the completion RPC. Verify that outcome before retrying.
      const latest = await readDurableJob(env, jobId);
      if (latest?.status === 'completed') {
        message.ack();
        return;
      }
      throw new Error('Persisted report completion is not yet confirmed.');
    }
    const leaseExpiry = current.lease_expires_at ? Date.parse(current.lease_expires_at) : 0;
    if (current.status === 'running' && Number.isFinite(leaseExpiry) && leaseExpiry > Date.now()) {
      message.retry({ delaySeconds: Math.max(1, Math.min(900, Math.ceil((leaseExpiry - Date.now()) / 1000) + 5)) });
      return;
    }
    if (current.attempt_count !== undefined && current.attempt_count < 6) {
      // Verify the producer binding before changing the durable job state.
      // Otherwise a missing binding can strand a requeued job without a queue delivery.
      if (!env.ANALYZER_JOBS_REQUEUE) throw new Error('Primary analyzer queue producer binding is not configured.');
      if (await requeueFromDeadLetter(env, jobId)) {
        await env.ANALYZER_JOBS_REQUEUE.send(createAnalyzerQueueMessage(jobId));
        message.ack();
        return;
      }
    }
    const job = await failDeadLetterJob(env, jobId);
    if (job?.status === 'failed') {
      await releaseReservation(env, job);
    } else {
      // A missing or conflicting terminal transition is not success. Another
      // worker may have completed/failed the job concurrently; re-read before
      // deciding whether to acknowledge this dead-letter delivery.
      const latest = await readDurableJob(env, jobId);
      if (latest?.status === 'failed') {
        await releaseReservation(env, latest);
      } else if (latest?.status !== 'completed' && latest !== null) {
        throw new Error('Dead-letter job was not terminally settled.');
      }
    }
  } catch (error) {
    console.error('[ANALYZER_DLQ_FINALIZATION_FAILED]', error instanceof Error ? error.name : 'unknown');
    message.retry({ delaySeconds: retryDelay(message.attempts) });
    return;
  }
  message.ack();
}

const consumer = {
  async queue(batch: QueueBatchLike, env: ConsumerEnv): Promise<void> {
    const primary = env.ANALYZER_JOBS_QUEUE_NAME || 'cyfsa-analyzer-jobs';
    const dlq = env.ANALYZER_JOBS_DLQ_NAME || 'cyfsa-analyzer-dead-letter';
    if (batch.queue !== primary && batch.queue !== dlq) throw new Error('Unexpected analyzer queue');
    // An explicitly enabled deployment alone may claim jobs; preflight and missing flags must not claim jobs, recover reports, or mutate
    // credits, including on dead-letter deliveries. Leave messages for a later run.
    if (env.ANALYZER_ENABLED !== 'true') {
      for (const message of batch.messages) message.retry({ delaySeconds: RETRY_MAX_SECONDS });
      return;
    }
    for (const message of batch.messages) {
      if (batch.queue === dlq) await processDeadLetter(message, env);
      else await processJob(message, env);
    }
  },
};

export { processDeadLetter, processJob, retryDelay };
export default consumer;
