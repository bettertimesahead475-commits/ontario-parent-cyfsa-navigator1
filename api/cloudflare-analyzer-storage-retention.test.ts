import { describe, expect, it, vi } from 'vitest';
import { runAnalyzerStorageRetention, type AnalyzerRetentionEnv } from '../workers/analyzer-storage-retention';

const origin = 'https://abcdefghijklmnopqrst.supabase.co';
const now = Date.parse('2026-12-09T12:00:00Z');
const env: AnalyzerRetentionEnv = {
  ANALYZER_RETENTION_MODE: 'apply',
  ANALYZER_RETENTION_PROJECT_REF: 'abcdefghijklmnopqrst',
  ANALYZER_RETENTION_STARTED_AT: '2026-12-07T04:00:00Z',
  STAGING_SUPABASE_URL: origin + '/',
  STAGING_SUPABASE_SERVICE_ROLE_KEY: 'synthetic-service-key',
};
const object = {
  object_name: 'inputs/req_1234567890_test.json',
  object_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  created_at: '2026-12-07T06:00:00Z',
  last_modified: '2026-12-07T07:00:00Z',
};
const mock = () => vi.fn<typeof fetch>();
const reply = (body: unknown) => Response.json(body);

describe('scheduled Analyzer storage retention', () => {
  it('defaults off without accessing credentials or making a request', async () => {
    const fetcher = mock();
    expect(await runAnalyzerStorageRetention({}, fetcher, now)).toEqual({ mode: 'off', eligible: 0, removed: 0 });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    { STAGING_SUPABASE_URL: 'https://wrong.supabase.co/' },
    { ANALYZER_RETENTION_STARTED_AT: undefined },
    { ANALYZER_RETENTION_STARTED_AT: '2026-12-10T00:00:00Z' },
    { ANALYZER_RETENTION_STARTED_AT: '2026-02-30T00:00:00Z' },
  ])('fails before network spend or mutation on invalid config', async (change) => {
    const fetcher = mock();
    await expect(runAnalyzerStorageRetention({ ...env, ...change }, fetcher, now)).rejects.toThrow(/RETENTION/);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('lists eligible metadata only in dry-run', async () => {
    const fetcher = mock().mockResolvedValueOnce(reply([object]));
    expect(await runAnalyzerStorageRetention({ ...env, ANALYZER_RETENTION_MODE: 'dry-run' }, fetcher, now))
      .toEqual({ mode: 'dry-run', eligible: 1, removed: 0 });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0][0]).toBe(origin + '/rest/v1/rpc/navigator_analysis_storage_expiry_candidates');
    expect(JSON.parse(fetcher.mock.calls[0][1]!.body as string)).toEqual({ p_since: '2026-12-07T04:00:00.000Z', p_limit: 25 });
  });

  it.each([
    { object_name: 'case_documents/private-report.json' },
    { object_name: 'inputs/../../wrong.json' },
    { created_at: '2026-12-06T07:00:00Z' },
    { last_modified: '2026-12-09T11:55:00Z' },
  ])('rejects an unexpected path, historical file or recent object', async (change) => {
    const fetcher = mock().mockResolvedValueOnce(reply([{ ...object, ...change }]));
    await expect(runAnalyzerStorageRetention(env, fetcher, now)).rejects.toThrow('RETENTION_CANDIDATES_INVALID');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('deletes an expired encrypted Binder assessment from the Analyzer bucket', async () => {
    const recovery = { ...object, object_name: 'caseassess_' + 'a'.repeat(32) + '.json' };
    const fetcher = mock().mockResolvedValueOnce(reply([recovery])).mockResolvedValueOnce(reply([recovery]))
      .mockResolvedValueOnce(reply([{ name: recovery.object_name }]));
    expect(await runAnalyzerStorageRetention(env, fetcher, now)).toEqual({ mode: 'apply', eligible: 1, removed: 1 });
    expect(JSON.parse(fetcher.mock.calls[2][1]!.body as string)).toEqual({ prefixes: [recovery.object_name] });
  });

  it('never deletes an object that changed after discovery', async () => {
    const fetcher = mock().mockResolvedValueOnce(reply([object])).mockResolvedValueOnce(reply([{
      ...object, last_modified: '2026-12-07T07:00:01Z',
    }]));
    expect(await runAnalyzerStorageRetention(env, fetcher, now)).toEqual({ mode: 'apply', eligible: 1, removed: 0 });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('deletes only revalidated paths from the designated bucket through the Storage API', async () => {
    const fetcher = mock().mockResolvedValueOnce(reply([object])).mockResolvedValueOnce(reply([object]))
      .mockResolvedValueOnce(reply([{ name: object.object_name }]));
    expect(await runAnalyzerStorageRetention(env, fetcher, now)).toEqual({ mode: 'apply', eligible: 1, removed: 1 });
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(fetcher.mock.calls[2][0]).toBe(origin + '/storage/v1/object/analysis_jobs');
    expect(fetcher.mock.calls[2][1]).toMatchObject({ method: 'DELETE', body: JSON.stringify({ prefixes: [object.object_name] }), redirect: 'manual' });
  });

  it('fails visibly on incomplete deletion instead of reporting success', async () => {
    const fetcher = mock().mockResolvedValueOnce(reply([object])).mockResolvedValueOnce(reply([object]))
      .mockResolvedValueOnce(reply([]));
    await expect(runAnalyzerStorageRetention(env, fetcher, now)).rejects.toThrow('RETENTION_DELETE_NOT_FULLY_CONFIRMED');
  });
});
