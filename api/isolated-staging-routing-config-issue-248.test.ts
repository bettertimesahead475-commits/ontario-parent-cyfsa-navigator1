// Offline acceptance for the isolated staging queue routing (issue #248). It reads the committed Wrangler files only.
// Nothing is deployed, no network is used, and no live resource is contacted.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ISOLATED_CONSUMER_WORKER,
  ISOLATED_DEAD_LETTER_QUEUE,
  ISOLATED_EXECUTOR_ENTRYPOINT,
  ISOLATED_EXECUTOR_WORKER,
  ISOLATED_JOBS_QUEUE,
  ISOLATED_PLACEHOLDER_ORIGIN,
  LIVE_DATABASE_ORIGINS,
  RESERVED_LIVE_NAMES,
} from '../shared/isolatedStagingAnalyzer';

const ROOT = resolve(__dirname, '..');
const read = (file: string) => JSON.parse(readFileSync(resolve(ROOT, file), 'utf8').replace(/^\s*\/\/.*$/gm, '')) as Record<string, any>;

const consumer = read('wrangler.isolated-staging-analyzer-consumer.jsonc');
const executor = read('wrangler.isolated-staging-analyzer-executor.jsonc');

const CONSUMER_KEYS = ['$schema', 'name', 'main', 'compatibility_date', 'workers_dev', 'preview_urls', 'vars', 'queues', 'services'];
const EXECUTOR_KEYS = ['$schema', 'name', 'main', 'compatibility_date', 'workers_dev', 'preview_urls', 'vars'];
const SECRET_LIKE = /SUPABASE|FIREBASE|ANTHROPIC|GEMINI|OPENAI|SECRET|TOKEN|PASSWORD|PRIVATE|DATABASE_URL|SERVICE_ROLE|API_KEY/i;

describe('isolated staging routing config (issue #248, offline)', () => {
  it('the consumer declares only the allowed binding kinds, so no live resource can be added by accident', () => {
    expect(Object.keys(consumer).sort()).toEqual([...CONSUMER_KEYS].sort());
  });

  it('the executor declares no queues, services or triggers', () => {
    expect(Object.keys(executor).sort()).toEqual([...EXECUTOR_KEYS].sort());
  });

  it('the consumer consumes only the isolated queue and its dead-letter queue', () => {
    const names = consumer.queues.consumers.map((c: { queue: string }) => c.queue).sort();
    expect(names).toEqual([ISOLATED_DEAD_LETTER_QUEUE, ISOLATED_JOBS_QUEUE].sort());
    const jobs = consumer.queues.consumers.find((c: { queue: string }) => c.queue === ISOLATED_JOBS_QUEUE);
    expect(jobs.dead_letter_queue).toBe(ISOLATED_DEAD_LETTER_QUEUE);
    expect(jobs.max_concurrency).toBe(1);
  });

  it('the consumer forwards work only to the isolated executor, never to a live executor', () => {
    expect(consumer.services).toHaveLength(1);
    const [service] = consumer.services;
    expect(service.binding).toBe('ANALYZER_EXECUTOR');
    expect(service.service).toBe(ISOLATED_EXECUTOR_WORKER);
    expect(service.entrypoint).toBe(ISOLATED_EXECUTOR_ENTRYPOINT);
    expect(RESERVED_LIVE_NAMES).not.toContain(service.service);
  });

  it('every worker and queue name in the isolated pair is unique and not a reserved live name', () => {
    const names = [consumer.name, executor.name, ISOLATED_JOBS_QUEUE, ISOLATED_DEAD_LETTER_QUEUE];
    for (const name of names) expect(RESERVED_LIVE_NAMES).not.toContain(name);
    expect(new Set(names).size).toBe(names.length);
    expect(consumer.name).toBe(ISOLATED_CONSUMER_WORKER);
  });

  it('the executor stays disabled and points at the placeholder database', () => {
    expect(executor.vars.ANALYZER_ENABLED).toBe('false');
    expect(executor.vars.ISOLATED_STAGING_DATABASE_ORIGIN).toBe(ISOLATED_PLACEHOLDER_ORIGIN);
    expect(executor.vars.ANALYZER_JOBS_QUEUE_NAME).toBe(ISOLATED_JOBS_QUEUE);
    expect(executor.vars.ANALYZER_JOBS_DLQ_NAME).toBe(ISOLATED_DEAD_LETTER_QUEUE);
  });

  it('neither committed config names a live database origin or contains a secret-like variable', () => {
    for (const config of [consumer, executor]) {
      const text = JSON.stringify(config);
      for (const origin of LIVE_DATABASE_ORIGINS) expect(text).not.toContain(origin);
      for (const key of Object.keys(config.vars ?? {})) expect(key).not.toMatch(SECRET_LIKE);
    }
  });

  it('the entry files for both workers exist in the tree', () => {
    expect(existsSync(resolve(ROOT, consumer.main))).toBe(true);
    expect(existsSync(resolve(ROOT, executor.main))).toBe(true);
  });

  it('no other Wrangler config binds an isolated queue or worker name (no live config reuses the isolated path)', () => {
    const isolatedNames = [ISOLATED_JOBS_QUEUE, ISOLATED_DEAD_LETTER_QUEUE, ISOLATED_CONSUMER_WORKER, ISOLATED_EXECUTOR_WORKER];
    const others = readdirSync(ROOT).filter(f => /^wrangler.*\.jsonc$/.test(f) && !f.startsWith('wrangler.isolated-staging-'));
    expect(others.length).toBeGreaterThan(0);
    for (const file of others) {
      const text = readFileSync(resolve(ROOT, file), 'utf8');
      for (const name of isolatedNames) expect(text, file).not.toContain(name);
    }
  });
});
