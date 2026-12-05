import { describe, expect, it, vi } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { resolveSupabaseTarget, supabaseEnvironment, PRODUCTION_SUPABASE_ORIGIN, STAGING_SUPABASE_ORIGIN } from '../functions/api/_supabase-target';
import { createStagingCreditRpc } from '../functions/api/_staging-credit-rpc';
import { readCounter } from '../functions/api/_free-trial';
import { onRequestGet } from '../functions/api/_supabase-reachability';
import { executeStagingJob, STAGING_DATABASE_ORIGIN } from '../workers/staging-job-service';

const PROD_URL = 'https://qboidsfpjuxeqtfotryj.supabase.co/';
const STAGING_URL = 'https://nxfhvebzzobegubefcda.supabase.co/';
const PROD_KEY = 'prod-service-key-synthetic';
const STAGING_KEY = 'staging-service-key-synthetic';

const both = {
  STAGING_SUPABASE_URL: STAGING_URL,
  STAGING_SUPABASE_SERVICE_ROLE_KEY: STAGING_KEY,
  PRODUCTION_SUPABASE_URL: PROD_URL,
  PRODUCTION_SUPABASE_SERVICE_ROLE_KEY: PROD_KEY,
};

function recordingFetch(body: unknown = { status: 'ok' }) {
  return vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }));
}

describe('per-environment Supabase target', () => {
  it('keeps staging when APP_ENVIRONMENT is unset or not production', () => {
    expect(supabaseEnvironment({})).toBe('staging');
    expect(supabaseEnvironment({ APP_ENVIRONMENT: 'staging' })).toBe('staging');
    expect(supabaseEnvironment({ APP_ENVIRONMENT: 'Production' })).toBe('staging');
    expect(resolveSupabaseTarget({ ...both })).toEqual({ environment: 'staging', url: STAGING_URL, serviceRoleKey: STAGING_KEY });
  });

  it('selects the production pair only when APP_ENVIRONMENT is exactly production', () => {
    expect(resolveSupabaseTarget({ ...both, APP_ENVIRONMENT: 'production' })).toEqual({ environment: 'production', url: PROD_URL, serviceRoleKey: PROD_KEY });
  });

  it('never falls back to staging credentials when production values are missing', () => {
    const target = resolveSupabaseTarget({ APP_ENVIRONMENT: 'production', STAGING_SUPABASE_URL: STAGING_URL, STAGING_SUPABASE_SERVICE_ROLE_KEY: STAGING_KEY });
    expect(target).toEqual({ environment: 'production', url: undefined, serviceRoleKey: undefined });
  });

  it('resolves the read key per environment and keeps staging unchanged', () => {
    expect(resolveSupabaseTarget({ ...both, APP_ENVIRONMENT: 'production', PRODUCTION_SUPABASE_READ_KEY: 'prod-read' }).readKey).toBe('prod-read');
    expect(resolveSupabaseTarget({ ...both, APP_ENVIRONMENT: 'production' }).readKey).toBeUndefined();
    expect(resolveSupabaseTarget({ ...both, STAGING_SUPABASE_READ_KEY: 'stg-read' }).readKey).toBe('stg-read');
  });

  it('no function source reads STAGING_SUPABASE_* directly outside the resolver', () => {
    const files = readdirSync(new URL('../functions/', import.meta.url), { recursive: true }) as string[];
    const offenders = files
      .filter(f => f.endsWith('.ts') && !f.includes('.test.') && !f.endsWith('_supabase-target.ts'))
      .filter(f => /\benv\??\.(STAGING|PRODUCTION)_SUPABASE_/.test(readFileSync(new URL(`../functions/${f}`, import.meta.url), 'utf8')));
    expect(offenders).toEqual([]);
  });

  it('credit RPC transport calls the production project only in production', async () => {
    const fetcher = recordingFetch({ status: 'reserved', reservation_id: 'r1' });
    await createStagingCreditRpc({ ...both, APP_ENVIRONMENT: 'production' }, fetcher as unknown as typeof fetch)('paid_reserve_credit', { p_uid: 'u' });
    expect(fetcher.mock.calls[0][0]).toBe(PROD_URL.replace(/\/$/, '') + '/rest/v1/rpc/paid_reserve_credit');
    expect((fetcher.mock.calls[0][1] as RequestInit).headers).toMatchObject({ apikey: PROD_KEY });

    const stagingFetch = recordingFetch({ status: 'reserved', reservation_id: 'r2' });
    await createStagingCreditRpc({ ...both }, stagingFetch as unknown as typeof fetch)('paid_reserve_credit', { p_uid: 'u' });
    expect(stagingFetch.mock.calls[0][0]).toContain('nxfhvebzzobegubefcda.supabase.co');
  });

  it('credit RPC refuses to run in production when only staging credentials exist', async () => {
    const fetcher = recordingFetch();
    await expect(createStagingCreditRpc({ APP_ENVIRONMENT: 'production', STAGING_SUPABASE_URL: STAGING_URL, STAGING_SUPABASE_SERVICE_ROLE_KEY: STAGING_KEY }, fetcher as unknown as typeof fetch)('paid_reserve_credit', {}))
      .rejects.toThrow('Staging RPC not configured');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('free-trial counter reads the production project only in production', async () => {
    const fetcher = recordingFetch([{ count: 2 }]);
    await readCounter({ ...both, APP_ENVIRONMENT: 'production' }, 'fq:abc', fetcher as unknown as typeof fetch);
    expect(String(fetcher.mock.calls[0][0])).toContain('qboidsfpjuxeqtfotryj.supabase.co/rest/v1/free_usage');
    expect(await readCounter({ APP_ENVIRONMENT: 'production', STAGING_SUPABASE_URL: STAGING_URL, STAGING_SUPABASE_SERVICE_ROLE_KEY: STAGING_KEY }, 'fq:abc', recordingFetch() as unknown as typeof fetch)).toBeNull();
  });

  it('reachability diagnostic validates the host for the active environment', async () => {
    const fetchSpy = vi.fn(async (_url: unknown) => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    try {
      const prodOk = await onRequestGet({ env: { ...both, APP_ENVIRONMENT: 'production' } } as any);
      expect(prodOk.status).toBe(200);
      expect(await prodOk.json()).toMatchObject({ reachable: true, databaseVerified: false });
      expect(String(fetchSpy.mock.calls[0][0])).toContain('qboidsfpjuxeqtfotryj.supabase.co/auth/v1/health');

      const stagingRejected = await onRequestGet({ env: { APP_ENVIRONMENT: 'production', STAGING_SUPABASE_URL: STAGING_URL } } as any);
      expect(stagingRejected.status).toBe(503);
      expect(await stagingRejected.json()).toMatchObject({ code: 'STAGING_SUPABASE_NOT_CONFIGURED' });

      const prodUrlInStaging = await onRequestGet({ env: { STAGING_SUPABASE_URL: PROD_URL } } as any);
      expect(prodUrlInStaging.status).toBe(503);
      expect(await prodUrlInStaging.json()).toMatchObject({ code: 'STAGING_SUPABASE_URL_REJECTED' });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps the production origin constant aligned with the production project', () => {
    expect(PRODUCTION_SUPABASE_ORIGIN).toBe('https://qboidsfpjuxeqtfotryj.supabase.co');
    expect(STAGING_SUPABASE_ORIGIN).toBe(STAGING_DATABASE_ORIGIN);
  });
});

describe('staging-only job entrypoint', () => {
  const body = {};
  it('refuses to run when APP_ENVIRONMENT is production, even with a staging URL', async () => {
    await expect(executeStagingJob({ APP_ENVIRONMENT: 'production', ANALYZER_ENABLED: 'true', STAGING_SUPABASE_URL: STAGING_URL } as any, body, 1, 'primary'))
      .rejects.toThrow('not permitted in production');
  });
});

describe('production queue consumer wrangler config', () => {
  it.each(['wrangler.production-analyzer-queue-consumer.jsonc', 'wrangler.production-analyzer-queue-preflight.jsonc'])('%s binds to the production project and keeps analyzer disabled', (file) => {
    const config = JSON.parse(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8').replace(/^\s*\/\/.*$/gm, ''));
    expect(config.vars.APP_ENVIRONMENT).toBe('production');
    expect(config.vars.PRODUCTION_SUPABASE_URL).toBe(PROD_URL);
    expect(config.vars.STAGING_SUPABASE_URL).toBeUndefined();
    expect(config.vars.ANALYZER_ENABLED).toBe('false');
    expect(JSON.stringify(config)).not.toContain('nxfhvebzzobegubefcda');
  });
});
