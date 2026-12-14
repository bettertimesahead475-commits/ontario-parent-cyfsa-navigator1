/**
 * Failure paths of batched checkpoint loading (Forensic jobs read 3 stages at a time, Quick Review reads serially).
 * Each case runs the real Storage-backed checkpoint store with a mocked fetch, once serially (the pre-batching
 * behaviour) and once in batches of 3, and requires the same result or the same error. Synthetic data only.
 */
import { describe, expect, it } from 'vitest';
import { createDurableCheckpointStore, loadCheckpoints } from '../../functions/api/_job-checkpoints';

const ENV = { STAGING_SUPABASE_URL: 'https://synthetic.invalid', STAGING_SUPABASE_SERVICE_ROLE_KEY: 'synthetic-not-a-key' } as any;
const JOB_ID = 'job_failure_paths_01';
const VERSION = 'v-current';
const STAGES = ['overview', 'redFlags', 'chronology', 'guidance', 'thresholds', 'timeline'];

type Reply = { status?: number; body?: unknown; raw?: string; delay?: number; reject?: Error };

function harness(replies: Record<string, Reply>) {
  const started: string[] = [];
  let inFlight = 0;
  let peak = 0;
  const fetcher = (async (url: string) => {
    const stage = String(url).split('/').pop()!.replace(/\.json$/, '');
    const reply = replies[stage] ?? { body: { version: VERSION, value: { [stage]: { summary: `synthetic ${stage}` } } } };
    started.push(stage);
    peak = Math.max(peak, ++inFlight);
    try {
      await new Promise(resolve => setTimeout(resolve, reply.delay ?? 5));
      if (reply.reject) throw reply.reject;
      return new Response(reply.raw ?? JSON.stringify(reply.body ?? null), { status: reply.status ?? 200 });
    } finally {
      inFlight--;
    }
  }) as unknown as typeof fetch;
  return { store: createDurableCheckpointStore(ENV, fetcher), started, peak: () => peak, inFlight: () => inFlight };
}

async function outcome(replies: Record<string, Reply>, batchSize: 1 | 3) {
  const h = harness(replies);
  try {
    const out = await loadCheckpoints(h.store, JOB_ID, STAGES, VERSION, batchSize);
    return { result: { keys: Object.keys(out), out }, h, inFlightAtSettle: h.inFlight() };
  } catch (error) {
    const e = error as { name?: string; message?: string; retryable?: unknown; status?: unknown };
    return { result: { error: { name: e.name, message: e.message, retryable: e.retryable, status: e.status } }, h, inFlightAtSettle: h.inFlight() };
  }
}

async function compare(replies: Record<string, Reply>) {
  const serial = await outcome(replies, 1);
  const batched = await outcome(replies, 3);
  expect(batched.result).toEqual(serial.result);
  expect(serial.h.peak()).toBe(1);
  expect(batched.h.peak()).toBeLessThanOrEqual(3);
  expect(batched.inFlightAtSettle).toBe(0);
  return { serial, batched };
}

describe('batched checkpoint loading matches serial loading on failure paths', () => {
  it.each([503, 500, 429, 408, 403, 401])('keeps the Storage error class and retry flag for HTTP %i', async status => {
    for (const stage of ['redFlags', 'thresholds']) {
      const { batched } = await compare({ [stage]: { status, body: { error: 'synthetic' } } });
      expect(batched.result).toMatchObject({ error: { name: 'DurableJobStorageError', status, retryable: status >= 500 || status === 429 || status === 408 } });
      const failingBatch = STAGES.indexOf(stage) < 3 ? 0 : 1;
      expect(batched.h.started).toHaveLength((failingBatch + 1) * 3);
    }
  });

  it('treats a read timeout or connection reset as a retryable Storage error', async () => {
    for (const reject of [new DOMException('The operation timed out.', 'TimeoutError'), new TypeError('connection reset')]) {
      const { batched } = await compare({ chronology: { reject } });
      expect(batched.result).toMatchObject({ error: { name: 'DurableJobStorageError', retryable: true } });
      expect(batched.h.started).not.toContain('guidance');
    }
  });

  it('reports the first failing stage in stage order, not the first to fail in time', async () => {
    const { batched } = await compare({ overview: { status: 503, delay: 30 }, redFlags: { status: 403, delay: 1 } });
    expect(batched.result).toMatchObject({ error: { status: 503, retryable: true } });
  });

  it.each([
    ['null body', null],
    ['non-string version', { version: 1, value: { a: 1 } }],
    ['missing value', { version: VERSION }],
    ['null value', { version: VERSION, value: null }],
    ['string value', { version: VERSION, value: 'x' }],
  ])('ignores a malformed checkpoint (%s) the same way', async (_label, body) => {
    const { batched } = await compare({ guidance: { body } });
    expect(batched.result).toMatchObject({ keys: ['overview', 'redFlags', 'chronology', 'thresholds', 'timeline'] });
  });

  it('surfaces a truncated checkpoint body as the same parse error', async () => {
    const { batched } = await compare({ redFlags: { raw: '{"version":"v-current","value":{"trunc' } });
    expect(batched.result).toMatchObject({ error: { name: 'SyntaxError' } });
  });

  it('treats a missing object (404 or 400 NoSuchKey) as no checkpoint', async () => {
    const { batched } = await compare({ overview: { status: 404, body: { statusCode: '404' } }, timeline: { status: 400, body: { code: 'NoSuchKey' } } });
    expect(batched.result).toMatchObject({ keys: ['redFlags', 'chronology', 'guidance', 'thresholds'] });
  });

  it('keeps stage order and version filtering for any completion order', async () => {
    for (let seed = 1; seed <= 20; seed++) {
      let x = seed;
      const rnd = () => ((x = (x * 1103515245 + 12345) % 2147483648) / 2147483648);
      const replies = Object.fromEntries(STAGES.map(stage => {
        const roll = rnd();
        const reply: Reply = roll < 0.2
          ? { status: 404, body: { statusCode: '404' } }
          : { body: { version: roll < 0.4 ? 'v-old' : VERSION, value: { [stage]: { seed } } } };
        return [stage, { ...reply, delay: Math.floor(rnd() * 15) }];
      }));
      await compare(replies);
    }
  });
});
