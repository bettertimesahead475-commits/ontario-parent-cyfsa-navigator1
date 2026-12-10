/**
 * Isolated staging analyzer: fail-closed configuration (issue #248).
 *
 * The existing "staging"-named queue and executor route to the live Navigator database, so this
 * module never treats those names or that database as staging. The isolated path uses uniquely
 * named proposed resources and an owner-supplied database origin. Until that origin is configured
 * and verified, the executor stays disabled and refuses to run.
 *
 * Messages name variables and origins only. Secret values are never echoed or logged.
 */

export const ISOLATED_APP_ENVIRONMENT = 'staging';

/** Proposed, uniquely named resources. Not created or deployed by this module. */
export const ISOLATED_JOBS_QUEUE = 'cyfsa-isolated-staging-analyzer-jobs';
export const ISOLATED_DEAD_LETTER_QUEUE = 'cyfsa-isolated-staging-analyzer-dead-letter';
export const ISOLATED_CONSUMER_WORKER = 'cyfsa-isolated-staging-analyzer-consumer';
export const ISOLATED_EXECUTOR_WORKER = 'cyfsa-isolated-staging-analyzer-executor';
export const ISOLATED_EXECUTOR_ENTRYPOINT = 'IsolatedStagingAnalyzerJobs';

/** Placeholder used in committed config. It is never a valid database and always fails the origin check. */
export const ISOLATED_PLACEHOLDER_ORIGIN = 'https://isolated-staging-placeholder.invalid';

/** Known live Navigator database origins. These are never accepted as isolated staging. */
export const LIVE_DATABASE_ORIGINS: readonly string[] = [
  'https://nxfhvebzzobegubefcda.supabase.co',
  'https://qboidsfpjuxeqtfotryj.supabase.co',
];

/** Queue and worker names that existing live-path configs use. The isolated path must not reuse them. */
export const RESERVED_LIVE_NAMES: readonly string[] = [
  'cyfsa-analyzer-jobs',
  'cyfsa-analyzer-dead-letter',
  'cyfsa-staging-analyzer-jobs',
  'cyfsa-staging-analyzer-dead-letter',
  'cyfsa-analyzer-queue-consumer',
  'cyfsa-staging-analyzer-queue-consumer',
  'cyfsa-navigator-staging',
  'cyfsa-navigator-git-staging',
];

export type IsolatedRole = 'consumer' | 'producer' | 'executor';

export interface IsolatedEnv {
  APP_ENVIRONMENT?: string;
  /** Owner-supplied origin of the isolated staging database. Absent or placeholder means unconfigured. */
  ISOLATED_STAGING_DATABASE_ORIGIN?: string;
  STAGING_SUPABASE_URL?: string;
  STAGING_SUPABASE_SERVICE_ROLE_KEY?: string;
  PRODUCTION_SUPABASE_URL?: string;
  PRODUCTION_SUPABASE_SERVICE_ROLE_KEY?: string;
  ANALYZER_ENABLED?: string;
  ANALYZER_JOBS_QUEUE_NAME?: string;
  ANALYZER_JOBS_DLQ_NAME?: string;
  ANTHROPIC_API_KEY?: string;
}

export class IsolatedStagingConfigError extends Error {
  readonly reasons: readonly string[];

  constructor(reasons: string[]) {
    super(`Isolated staging analyzer configuration rejected: ${reasons.join('; ')}`);
    this.name = 'IsolatedStagingConfigError';
    this.reasons = reasons;
  }
}

const isPresent = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

/** Returns the origin of a URL, or undefined if it cannot be parsed. */
export function originOf(url: string | undefined): string | undefined {
  if (!isPresent(url)) return undefined;
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

/** True when the value is a usable, non-placeholder, non-live isolated database origin. */
export function isAcceptableIsolatedOrigin(origin: string | undefined): boolean {
  if (!origin) return false;
  if (origin === ISOLATED_PLACEHOLDER_ORIGIN) return false;
  if (origin.endsWith('.invalid') || origin.endsWith('.localhost')) return false;
  if (LIVE_DATABASE_ORIGINS.includes(origin)) return false;
  return originOf(origin) === origin && origin.startsWith('https://');
}

/** Returns every reason the role's environment is unsafe. An empty array means it is accepted. */
export function isolatedStagingReasons(env: IsolatedEnv | undefined, role: IsolatedRole): string[] {
  const reasons: string[] = [];
  if (!env) return ['Isolated staging environment check failed: no environment was provided'];

  if (env.APP_ENVIRONMENT === 'production') {
    reasons.push('Isolated staging analyzer execution is not permitted in production');
  } else if (env.APP_ENVIRONMENT !== ISOLATED_APP_ENVIRONMENT) {
    reasons.push("Isolated staging environment check failed: APP_ENVIRONMENT must be exactly 'staging'");
  }

  if (isPresent(env.PRODUCTION_SUPABASE_URL) || isPresent(env.PRODUCTION_SUPABASE_SERVICE_ROLE_KEY)) {
    reasons.push('Isolated staging database isolation check failed: a production Supabase binding is present');
  }

  if (role === 'executor' || role === 'producer') {
    const isolatedOrigin = env.ISOLATED_STAGING_DATABASE_ORIGIN;
    if (!isAcceptableIsolatedOrigin(isolatedOrigin)) {
      reasons.push(
        'Isolated staging database isolation check failed: ISOLATED_STAGING_DATABASE_ORIGIN is unconfigured, a placeholder, or a live origin',
      );
    } else if (originOf(env.STAGING_SUPABASE_URL) !== isolatedOrigin) {
      reasons.push('Isolated staging database isolation check failed: STAGING_SUPABASE_URL does not match ISOLATED_STAGING_DATABASE_ORIGIN');
    }
  }

  if (role === 'executor') {
    if (env.ANALYZER_ENABLED !== 'true') {
      reasons.push("Isolated staging analyzer execution is disabled: ANALYZER_ENABLED must be 'true'");
    }

    if (!isPresent(env.ANTHROPIC_API_KEY) || !isPresent(env.STAGING_SUPABASE_SERVICE_ROLE_KEY)) {
      reasons.push('Isolated staging execution credentials missing: ANTHROPIC_API_KEY and STAGING_SUPABASE_SERVICE_ROLE_KEY must be set');
    }

    if (env.ANALYZER_JOBS_QUEUE_NAME !== ISOLATED_JOBS_QUEUE || env.ANALYZER_JOBS_DLQ_NAME !== ISOLATED_DEAD_LETTER_QUEUE) {
      reasons.push('Isolated staging queue isolation check failed: queue and dead-letter names must be the isolated pair');
    }
  }
  return reasons;
}

/** Throws IsolatedStagingConfigError listing every failed check. Call at the start of an isolated entrypoint. */
export function assertIsolatedStagingEnvironment(env: IsolatedEnv | undefined, role: IsolatedRole): void {
  const reasons = isolatedStagingReasons(env, role);
  if (reasons.length > 0) throw new IsolatedStagingConfigError(reasons);
}

/** Minimal shape of a Wrangler config after JSONC comments are removed. */
export interface WranglerLike {
  name?: string;
  main?: string;
  vars?: Record<string, string>;
  queues?: {
    producers?: Array<{ binding?: string; queue?: string }>;
    consumers?: Array<{ queue?: string; dead_letter_queue?: string }>;
  };
  services?: Array<{ binding?: string; service?: string; entrypoint?: string }>;
}

export interface IsolatedTopology {
  consumer: WranglerLike;
  executor: WranglerLike;
}

/** Static checks on the isolated Wrangler configs. This validates configuration text, not what is deployed. */
export function isolatedTopologyViolations(topology: IsolatedTopology): string[] {
  const v: string[] = [];
  const { consumer, executor } = topology;

  if (consumer.name !== ISOLATED_CONSUMER_WORKER) v.push(`consumer: name must be ${ISOLATED_CONSUMER_WORKER}`);
  if (executor.name !== ISOLATED_EXECUTOR_WORKER) v.push(`executor: name must be ${ISOLATED_EXECUTOR_WORKER}`);

  if (consumer.vars?.APP_ENVIRONMENT !== ISOLATED_APP_ENVIRONMENT) v.push('consumer: APP_ENVIRONMENT must be staging');
  if (executor.vars?.APP_ENVIRONMENT !== ISOLATED_APP_ENVIRONMENT) v.push('executor: APP_ENVIRONMENT must be staging');

  if (executor.vars?.ANALYZER_ENABLED !== 'false') v.push('executor: ANALYZER_ENABLED must stay false until the isolated database is configured');
  const configuredOrigin = executor.vars?.ISOLATED_STAGING_DATABASE_ORIGIN;
  if (configuredOrigin !== ISOLATED_PLACEHOLDER_ORIGIN &&
      (configuredOrigin !== 'https://ebdnxzcvcyogjaiqydkt.supabase.co' ||
       originOf(executor.vars?.STAGING_SUPABASE_URL) !== configuredOrigin)) {
    v.push('executor: database must be the approved isolated QA origin with matching URL, or the disabled placeholder');
  }
  if (executor.vars?.ANALYZER_JOBS_QUEUE_NAME !== ISOLATED_JOBS_QUEUE) v.push(`executor: ANALYZER_JOBS_QUEUE_NAME must be ${ISOLATED_JOBS_QUEUE}`);
  if (executor.vars?.ANALYZER_JOBS_DLQ_NAME !== ISOLATED_DEAD_LETTER_QUEUE) v.push(`executor: ANALYZER_JOBS_DLQ_NAME must be ${ISOLATED_DEAD_LETTER_QUEUE}`);

  const consumerQueues = (consumer.queues?.consumers ?? []).map((c) => String(c.queue)).sort((a, b) => a.localeCompare(b));
  if (JSON.stringify(consumerQueues) !== JSON.stringify([ISOLATED_DEAD_LETTER_QUEUE, ISOLATED_JOBS_QUEUE])) {
    v.push('consumer: must consume exactly the isolated jobs and dead-letter queues');
  }
  const primary = (consumer.queues?.consumers ?? []).find((c) => c.queue === ISOLATED_JOBS_QUEUE);
  if (!primary || primary.dead_letter_queue !== ISOLATED_DEAD_LETTER_QUEUE) {
    v.push(`consumer: ${ISOLATED_JOBS_QUEUE} must dead-letter to ${ISOLATED_DEAD_LETTER_QUEUE}`);
  }
  if ((consumer.queues?.producers ?? []).length > 0) v.push('consumer: must not produce to any queue');

  const binding = (consumer.services ?? []).find((s) => s.binding === 'ANALYZER_EXECUTOR');
  if (!binding || binding.service !== ISOLATED_EXECUTOR_WORKER || binding.entrypoint !== ISOLATED_EXECUTOR_ENTRYPOINT) {
    v.push(`consumer: ANALYZER_EXECUTOR must bind to ${ISOLATED_EXECUTOR_WORKER} entrypoint ${ISOLATED_EXECUTOR_ENTRYPOINT}`);
  }

  const serialised = JSON.stringify(topology);
  if (/PRODUCTION_SUPABASE|qboidsfpjuxeqtfotryj|nxfhvebzzobegubefcda/.test(serialised)) {
    v.push('isolated topology references a production or live Supabase binding');
  }
  for (const reserved of RESERVED_LIVE_NAMES) {
    if (serialised.includes(`"${reserved}"`)) v.push(`isolated topology reuses reserved live name ${reserved}`);
  }
  return v;
}

/**
 * Refuses any request whose origin is not the isolated origin, and refuses every redirect.
 * Redirects are fetched with redirect: 'manual' and any 3xx response is an error, so a redirect can never carry a
 * request to another origin. Refused requests never reach the network.
 */
export function createIsolatedNetworkGuard(isolatedOrigin: string, innerFetch: typeof fetch = fetch): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const target = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (originOf(target) !== isolatedOrigin) {
      throw new Error('Isolated staging network guard refused a non-isolated origin');
    }
    const response = await innerFetch(input, { ...init, redirect: 'manual' });
    if (response && response.status >= 300 && response.status < 400) {
      throw new Error('Isolated staging network guard refused a redirect');
    }
    return response;
  }) as typeof fetch;
}

/**
 * The only database settings an isolated caller may use. It is an allowlist: no production key, no provider key.
 * It asserts the producer role first, so the origin, the production-binding and APP_ENVIRONMENT rules all apply.
 */
export function isolatedDatabaseEnv(env: IsolatedEnv | undefined): {
  APP_ENVIRONMENT: 'staging';
  STAGING_SUPABASE_URL: string;
  STAGING_SUPABASE_SERVICE_ROLE_KEY: string;
  origin: string;
} {
  assertIsolatedStagingEnvironment(env, 'producer');
  const origin = originOf(env?.STAGING_SUPABASE_URL) as string;
  return {
    APP_ENVIRONMENT: 'staging',
    STAGING_SUPABASE_URL: env?.STAGING_SUPABASE_URL as string,
    STAGING_SUPABASE_SERVICE_ROLE_KEY: env?.STAGING_SUPABASE_SERVICE_ROLE_KEY as string,
    origin,
  };
}

/** The isolated Firebase project. Tokens must be issued for it: the verifier checks the audience and issuer. */
export function isolatedFirebaseEnv(env: { ISOLATED_FIREBASE_PROJECT_ID?: string; FIREBASE_PROJECT_ID?: string } | undefined): {
  FIREBASE_PROJECT_ID: string;
} {
  const id = env?.ISOLATED_FIREBASE_PROJECT_ID;
  if (!isPresent(id) || !/^[a-z0-9-]{6,30}$/.test(id)) {
    throw new IsolatedStagingConfigError(['Isolated staging identity check failed: ISOLATED_FIREBASE_PROJECT_ID is unconfigured or malformed']);
  }
  if (isPresent(env?.FIREBASE_PROJECT_ID) && env?.FIREBASE_PROJECT_ID === id) {
    throw new IsolatedStagingConfigError(['Isolated staging identity check failed: ISOLATED_FIREBASE_PROJECT_ID must differ from FIREBASE_PROJECT_ID']);
  }
  return { FIREBASE_PROJECT_ID: id };
}
