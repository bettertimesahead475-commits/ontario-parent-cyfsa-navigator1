import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadCheckpoints, type CheckpointStore } from '../functions/api/_job-checkpoints';

const STAGES = ['overview', 'redFlags', 'chronology', 'guidance', 'thresholds', 'timeline'];
const JOB_ID = 'job_checkpoints_test';

afterEach(() => vi.useRealTimers());

describe('loadCheckpoints', () => {
  it('loads six stages in two bounded batches and preserves stage order and version filtering', async () => {
    vi.useFakeTimers();
    let inFlight = 0;
    let peak = 0;
    const load: CheckpointStore['load'] = async (jobId, stage) => {
      expect(jobId).toBe(JOB_ID);
      peak = Math.max(peak, ++inFlight);
      await new Promise(resolve => setTimeout(resolve, 250));
      inFlight--;
      if (stage === 'redFlags') return null;
      return { version: stage === 'chronology' ? 'old' : 'current', value: { stage } };
    };
    const start = Date.now();
    const result = loadCheckpoints({ load, save: vi.fn() }, JOB_ID, STAGES, 'current', 3);
    await vi.runAllTimersAsync();
    expect(Object.keys(await result)).toEqual(['overview', 'guidance', 'thresholds', 'timeline']);
    expect(await result).toMatchObject({ overview: { stage: 'overview' }, timeline: { stage: 'timeline' } });
    expect(Date.now() - start).toBe(500);
    expect(peak).toBe(3);

    const serialStart = Date.now();
    peak = 0;
    const serial = loadCheckpoints({ load, save: vi.fn() }, JOB_ID, STAGES, 'current');
    await vi.runAllTimersAsync();
    expect(await serial).toEqual(await result);
    expect(Date.now() - serialStart).toBe(1500);
    expect(peak).toBe(1);
  });

  it('propagates the first failure in stage order and does not start the next batch', async () => {
    vi.useFakeTimers();
    const firstFailure = new Error('first stage failed');
    const load = vi.fn<CheckpointStore['load']>(async (_jobId, stage) => {
      await new Promise(resolve => setTimeout(resolve, stage === 'overview' ? 200 : 100));
      if (stage === 'overview') throw firstFailure;
      if (stage === 'redFlags') throw new Error('later stage failed first');
      return null;
    });
    const rejection = expect(loadCheckpoints({ load, save: vi.fn() }, JOB_ID, STAGES, 'current', 3)).rejects.toBe(firstFailure);
    await vi.runAllTimersAsync();
    await rejection;
    expect(load.mock.calls.map(([, stage]) => stage)).not.toContain('guidance');
  });
});
