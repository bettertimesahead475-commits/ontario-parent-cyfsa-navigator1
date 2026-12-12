import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  ISOLATED_CONSUMER_WORKER,
  ISOLATED_DEAD_LETTER_QUEUE,
  ISOLATED_EXECUTOR_WORKER,
  ISOLATED_JOBS_QUEUE,
  ISOLATED_PLACEHOLDER_ORIGIN,
  RESERVED_LIVE_NAMES,
  assertIsolatedStagingEnvironment,
  isolatedStagingReasons,
  isolatedTopologyViolations,
  type IsolatedEnv,
  type WranglerLike,
} from '../shared/isolatedStagingAnalyzer';
import relay from '../workers/isolated-staging-queue-relay';

// Fixture origins. None of these is a real database. The live origins are rejected by name.
const FIXTURE_ORIGIN = 'https://isolatedfixture000000000000.supabase.co';
const LIVE_A = 'https://nxfhvebzzobegubefcda.supabase.co';
const LIVE_B = 'https://qboidsfpjuxeqtfotryj.supabase.co';
const FAKE = 'fake-test-value';

const configured: IsolatedEnv = {
  APP_ENVIRONMENT: 'staging',
  ANALYZER_ENABLED: 'true',
  ISOLATED_STAGING_DATABASE_ORIGIN: FIXTURE_ORIGIN,
  STAGING_SUPABASE_URL: `${FIXTURE_ORIGIN}/`,
  STAGING_SUPABASE_SERVICE_ROLE_KEY: FAKE,
  ANTHROPIC_API_KEY: FAKE,
  ANALYZER_JOBS_QUEUE_NAME: ISOLATED_JOBS_QUEUE,
  ANALYZER_JOBS_DLQ_NAME: ISOLATED_DEAD_LETTER_QUEUE,
};

function loadConfig(filename: string): WranglerLike {
  const raw = readFileSync(new URL(`../${filename}`, import.meta.url), 'utf8');
  return JSON.parse(raw.replace(/^\s*\/\/.*$/gm, ''));
}

describe('isolated staging executor fails closed (issue #248)', () => {
  it('accepts a fully configured isolated environment', () => {
    expect(isolatedStagingReasons(configured, 'executor')).toEqual([]);
    expect(() => assertIsolatedStagingEnvironment(configured, 'executor')).not.toThrow();
  });

  it('stays disabled while the database is unconfigured (placeholder origin)', () => {
    const env = { ...configured, ANALYZER_ENABLED: 'false', ISOLATED_STAGING_DATABASE_ORIGIN: ISOLATED_PLACEHOLDER_ORIGIN };
    expect(() => assertIsolatedStagingEnvironment(env, 'executor')).toThrow(/disabled/);
    expect(() => assertIsolatedStagingEnvironment(env, 'executor')).toThrow(/isolation check failed/);
  });

  it('rejects when the isolated origin is missing, even with analyzer enabled', () => {
    const { ISOLATED_STAGING_DATABASE_ORIGIN: _omit, ...env } = configured;
    expect(isolatedStagingReasons(env, 'executor').join(' ')).toMatch(/ISOLATED_STAGING_DATABASE_ORIGIN is unconfigured/);
  });

  it('rejects both known live database origins, even when configured as isolated', () => {
    for (const live of [LIVE_A, LIVE_B]) {
      const env = { ...configured, ISOLATED_STAGING_DATABASE_ORIGIN: live, STAGING_SUPABASE_URL: live };
      expect(() => assertIsolatedStagingEnvironment(env, 'executor')).toThrow(/live origin/);
    }
  });

  it('rejects a STAGING_SUPABASE_URL that does not match the isolated origin', () => {
    const env = { ...configured, STAGING_SUPABASE_URL: LIVE_A };
    expect(() => assertIsolatedStagingEnvironment(env, 'executor')).toThrow(/does not match/);
  });

  it('rejects when analyzer execution is not enabled', () => {
    for (const flag of [undefined, 'false', 'TRUE', '1']) {
      expect(() => assertIsolatedStagingEnvironment({ ...configured, ANALYZER_ENABLED: flag }, 'executor')).toThrow(/disabled/);
    }
  });

  it('rejects when APP_ENVIRONMENT is unset, unexpected, or production', () => {
    const { APP_ENVIRONMENT: _omit, ...unset } = configured;
    expect(() => assertIsolatedStagingEnvironment(unset, 'executor')).toThrow(/exactly 'staging'/);
    expect(() => assertIsolatedStagingEnvironment({ ...configured, APP_ENVIRONMENT: 'Staging' }, 'executor')).toThrow(/exactly 'staging'/);
    expect(() => assertIsolatedStagingEnvironment({ ...configured, APP_ENVIRONMENT: 'production' }, 'executor')).toThrow(/not permitted in production/);
  });

  it('rejects any production Supabase binding', () => {
    const env = { ...configured, PRODUCTION_SUPABASE_URL: LIVE_B };
    expect(() => assertIsolatedStagingEnvironment(env, 'executor')).toThrow(/production Supabase binding/);
  });

  it('rejects the legacy staging queue names, which route to the live executor', () => {
    const env = { ...configured, ANALYZER_JOBS_QUEUE_NAME: 'cyfsa-staging-analyzer-jobs', ANALYZER_JOBS_DLQ_NAME: 'cyfsa-staging-analyzer-dead-letter' };
    expect(() => assertIsolatedStagingEnvironment(env, 'executor')).toThrow(/queue isolation check failed/);
  });

  it('rejects missing credentials without printing their values', () => {
    const env = { ...configured, ANTHROPIC_API_KEY: '', STAGING_SUPABASE_SERVICE_ROLE_KEY: undefined };
    let message = '';
    try { assertIsolatedStagingEnvironment(env, 'executor'); } catch (error) { message = String(error); }
    expect(message).toMatch(/credentials missing/);
    expect(message).not.toContain(FAKE);
  });

  it('refuses a missing environment object', () => {
    expect(() => assertIsolatedStagingEnvironment(undefined, 'executor')).toThrow(/no environment/);
  });
});

describe('isolated Wrangler configuration', () => {
  const consumer = loadConfig('wrangler.isolated-staging-analyzer-consumer.jsonc');
  const executor = loadConfig('wrangler.isolated-staging-analyzer-executor.jsonc');

  it('has no topology violations for the proposed consumer and executor', () => {
    expect(isolatedTopologyViolations({ consumer, executor })).toEqual([]);
  });

  it('keeps the executor disabled with the approved isolated QA database', () => {
    expect(executor.vars?.ANALYZER_ENABLED).toBe('false');
    expect(executor.vars?.ISOLATED_STAGING_DATABASE_ORIGIN).toBe('https://ebdnxzcvcyogjaiqydkt.supabase.co');
    expect(executor.vars?.STAGING_SUPABASE_URL).toBe(executor.vars?.ISOLATED_STAGING_DATABASE_ORIGIN);
  });

  it('rejects an unapproved database even when the executor is disabled', () => {
    const bad = { ...executor, vars: { ...executor.vars, ISOLATED_STAGING_DATABASE_ORIGIN: FIXTURE_ORIGIN, STAGING_SUPABASE_URL: FIXTURE_ORIGIN } };
    expect(isolatedTopologyViolations({ consumer, executor: bad }).join(' ')).toMatch(/approved isolated QA origin/);
  });

  it('binds the consumer only to its own executor, never to a live Worker', () => {
    expect(consumer.services).toEqual([
      { binding: 'ANALYZER_EXECUTOR', service: ISOLATED_EXECUTOR_WORKER, entrypoint: 'IsolatedStagingAnalyzerJobs' },
    ]);
    expect(consumer.name).toBe(ISOLATED_CONSUMER_WORKER);
  });

  it('detects a regression that points the consumer at a reserved live executor name', () => {
    const bad = JSON.parse(JSON.stringify(consumer)) as WranglerLike;
    bad.services = [{ binding: 'ANALYZER_EXECUTOR', service: 'cyfsa-analyzer-queue-consumer', entrypoint: 'IsolatedStagingAnalyzerJobs' }];
    expect(isolatedTopologyViolations({ consumer: bad, executor }).join(' ')).toMatch(/ANALYZER_EXECUTOR must bind/);
  });

  it('detects a regression that enables the executor', () => {
    const bad = JSON.parse(JSON.stringify(executor)) as WranglerLike;
    bad.vars = { ...bad.vars, ANALYZER_ENABLED: 'true' };
    expect(isolatedTopologyViolations({ consumer, executor: bad }).join(' ')).toMatch(/must stay false/);
  });
});

describe('compatibility with the existing live-path names (issue #248)', () => {
  it('uses proposed names that collide with no reserved live queue, worker or project name', () => {
    const proposed = [ISOLATED_JOBS_QUEUE, ISOLATED_DEAD_LETTER_QUEUE, ISOLATED_CONSUMER_WORKER, ISOLATED_EXECUTOR_WORKER];
    for (const name of proposed) expect(RESERVED_LIVE_NAMES).not.toContain(name);
    expect(new Set(proposed).size).toBe(4);
  });

  it('does not collide with the Worker names of any existing wrangler config', () => {
    const existing = readdirSync(new URL('..', import.meta.url))
      .filter((f) => /^wrangler\..*\.jsonc$/.test(f) && !f.startsWith('wrangler.isolated-'))
      .map((f) => loadConfig(f).name)
      .filter((n): n is string => typeof n === 'string');
    expect(existing).not.toContain(ISOLATED_CONSUMER_WORKER);
    expect(existing).not.toContain(ISOLATED_EXECUTOR_WORKER);
  });
});

describe('isolated queue relay refuses everything except the isolated pair', () => {
  const delivery = (body: unknown) => ({ body, attempts: 1, ack: vi.fn(), retry: vi.fn() });

  it('rejects the live staging queue name outright', async () => {
    await expect(relay.queue({ queue: 'cyfsa-staging-analyzer-jobs', messages: [] }, {})).rejects.toThrow(/Unexpected isolated staging queue/);
  });

  it('retries a delivery when the executor binding is missing', async () => {
    await expect(relay.queue({ queue: ISOLATED_JOBS_QUEUE, messages: [] }, {})).rejects.toThrow(/binding missing/);
  });

  it('acknowledges a malformed message without calling the executor', async () => {
    const executor = { processJob: vi.fn() };
    const message = delivery({ version: 1, jobId: 'job_12345678', documentText: 'private' });
    await relay.queue({ queue: ISOLATED_JOBS_QUEUE, messages: [message] }, { ANALYZER_EXECUTOR: executor });
    expect(message.ack).toHaveBeenCalled();
    expect(executor.processJob).not.toHaveBeenCalled();
  });

  it('forwards a valid job to the executor on the primary channel and honours its ack', async () => {
    const executor = { processJob: vi.fn().mockResolvedValue({ action: 'ack' }) };
    const message = delivery({ version: 1, jobId: 'job_12345678' });
    await relay.queue({ queue: ISOLATED_JOBS_QUEUE, messages: [message] }, { ANALYZER_EXECUTOR: executor });
    expect(executor.processJob).toHaveBeenCalledWith({ version: 1, jobId: 'job_12345678' }, 1, 'primary');
    expect(message.ack).toHaveBeenCalled();
  });

  it('retries the same job when the executor throws, without acknowledging it', async () => {
    const executor = { processJob: vi.fn().mockRejectedValue(new Error('boom')) };
    const message = delivery({ version: 1, jobId: 'job_12345678' });
    await relay.queue({ queue: ISOLATED_DEAD_LETTER_QUEUE, messages: [message] }, { ANALYZER_EXECUTOR: executor });
    expect(executor.processJob).toHaveBeenCalledWith({ version: 1, jobId: 'job_12345678' }, 1, 'dead-letter');
    expect(message.ack).not.toHaveBeenCalled();
    expect(message.retry).toHaveBeenCalledWith({ delaySeconds: 30 });
  });
});
