/**
 * Isolated staging processing adapter (issue #248).
 *
 * Runs the existing durable analyzer consumer (processJob / processDeadLetter) against the isolated database only.
 * It never reads the live environment directly. It builds a scoped environment from explicitly named fields:
 *   - Supabase URL and service key come only from STAGING_SUPABASE_* after the isolated origin check.
 *   - Provider keys (ANTHROPIC_API_KEY, GEMINI_API_KEY) are never copied, so no provider credential is reachable.
 *   - Model calls go to an injected generate function. The default refuses, so no billable call happens without an
 *     explicit injection.
 *   - The fetch passed into the handler is guarded to the isolated origin. Helpers that call global fetch still
 *     resolve through the scoped environment, which holds only the isolated URL.
 * The executor entrypoint stays disabled while ANALYZER_ENABLED is not 'true' or the isolated database is unconfigured.
 */

import { processDeadLetter, processJob, type ConsumerEnv } from './analyzer-queue-consumer';
import { parseAnalyzerQueueMessage } from '../functions/api/_analyzer-queue-contract';
import {
  ISOLATED_DEAD_LETTER_QUEUE,
  ISOLATED_JOBS_QUEUE,
  assertIsolatedStagingEnvironment,
  originOf,
  type IsolatedEnv,
} from '../shared/isolatedStagingAnalyzer';

export const ISOLATED_MODEL_NOT_CONFIGURED = 'ISOLATED_MODEL_NOT_CONFIGURED';

export type IsolatedDisposition = { action: 'ack' } | { action: 'retry'; delaySeconds: number };

type GenerateOverride = NonNullable<ConsumerEnv['generateOverride']>;

export interface IsolatedAdapterDeps {
  /** Injected model function. Absent in this build, so the default refuses every call. */
  generate?: GenerateOverride;
  /** Injected inner fetch for the isolated origin (tests). Defaults to the platform fetch, behind the origin guard. */
  innerFetch?: typeof fetch;
  ledgerStore?: ConsumerEnv['ledgerStore'];
  checkpointStore?: ConsumerEnv['checkpointStore'];
}

/** Model default. Refuses without contacting any provider, and is never retryable. */
export const failClosedGenerate = (() => {
  throw Object.assign(new Error('Isolated staging model adapter is not configured'), {
    code: ISOLATED_MODEL_NOT_CONFIGURED,
    retryable: false,
  });
}) as unknown as GenerateOverride;

/** Refuses any request whose origin is not the isolated origin. Refused requests never reach the network. */
export function createIsolatedNetworkGuard(isolatedOrigin: string, innerFetch: typeof fetch = fetch): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const target = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (originOf(target) !== isolatedOrigin) {
      throw new Error('Isolated staging network guard refused a non-isolated origin');
    }
    return innerFetch(input, init);
  }) as typeof fetch;
}

/**
 * Builds the environment the consumer receives. It is an explicit allowlist: nothing else is copied.
 * Throws when the isolated configuration is not valid, so a disabled or unconfigured executor never runs.
 */
export function scopeIsolatedEnv(env: IsolatedEnv & Record<string, unknown>, deps: IsolatedAdapterDeps = {}): ConsumerEnv {
  assertIsolatedStagingEnvironment(env, 'executor');
  const origin = originOf(env.STAGING_SUPABASE_URL) as string;
  return {
    APP_ENVIRONMENT: 'staging',
    ANALYZER_ENABLED: 'true',
    STAGING_SUPABASE_URL: env.STAGING_SUPABASE_URL,
    STAGING_SUPABASE_SERVICE_ROLE_KEY: env.STAGING_SUPABASE_SERVICE_ROLE_KEY,
    ANALYZER_JOBS_QUEUE_NAME: ISOLATED_JOBS_QUEUE,
    ANALYZER_JOBS_DLQ_NAME: ISOLATED_DEAD_LETTER_QUEUE,
    ANALYZER_JOB_LEDGER: typeof env.ANALYZER_JOB_LEDGER === 'string' ? env.ANALYZER_JOB_LEDGER : undefined,
    ANALYZER_JOB_CHECKPOINTS: typeof env.ANALYZER_JOB_CHECKPOINTS === 'string' ? env.ANALYZER_JOB_CHECKPOINTS : undefined,
    ANALYZER_MAX_JOB_CLAIMS: typeof env.ANALYZER_MAX_JOB_CLAIMS === 'string' ? env.ANALYZER_MAX_JOB_CLAIMS : undefined,
    FIREBASE_PROJECT_ID: typeof env.FIREBASE_PROJECT_ID === 'string' ? env.FIREBASE_PROJECT_ID : undefined,
    ledgerStore: deps.ledgerStore,
    checkpointStore: deps.checkpointStore,
    generateOverride: deps.generate ?? failClosedGenerate,
    fetcherOverride: createIsolatedNetworkGuard(origin, deps.innerFetch ?? fetch),
  } as unknown as ConsumerEnv;
}

/**
 * Processes one delivery on the isolated path and returns the disposition the relay applies.
 * Mirrors the existing staging executor: the same delivery checks, then the existing consumer.
 */
export async function processIsolatedDelivery(
  body: unknown,
  attempts: number,
  channel: 'primary' | 'dead-letter',
  env: IsolatedEnv & Record<string, unknown>,
  deps: IsolatedAdapterDeps = {},
): Promise<IsolatedDisposition> {
  const scoped = scopeIsolatedEnv(env, deps);
  const parsed = parseAnalyzerQueueMessage(body);
  if (!Number.isInteger(attempts) || attempts < 1 || attempts > 1000) throw new Error('Invalid delivery attempt');
  if (channel !== 'primary' && channel !== 'dead-letter') throw new Error('Invalid queue channel');

  let result: IsolatedDisposition = { action: 'retry', delaySeconds: 30 };
  const message = {
    body: parsed,
    attempts,
    ack() { result = { action: 'ack' }; },
    retry(options?: { delaySeconds?: number }) { result = { action: 'retry', delaySeconds: options?.delaySeconds ?? 30 }; },
  };
  if (channel === 'primary') await processJob(message, scoped);
  else await processDeadLetter(message, scoped);
  return result;
}
