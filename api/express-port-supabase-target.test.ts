/**
 * The Pages port gate and free-use store must follow the deployment's Supabase target (resolveSupabaseTarget).
 * Production must never read or write staging, and missing production values must fail closed.
 */
import { describe, expect, it } from 'vitest';
import { supabaseConfigFor, consumeFreeToolUse, requirePortSession, type PortAuthEnv } from '../functions/api/_express-port-auth';
import { STAGING_SUPABASE_ORIGIN, PRODUCTION_SUPABASE_ORIGIN } from '../functions/api/_supabase-target';

const STAGING = { STAGING_SUPABASE_URL: STAGING_SUPABASE_ORIGIN, STAGING_SUPABASE_SERVICE_ROLE_KEY: 'staging-key' };
const PRODUCTION = { PRODUCTION_SUPABASE_URL: PRODUCTION_SUPABASE_ORIGIN, PRODUCTION_SUPABASE_SERVICE_ROLE_KEY: 'production-key' };

function recordingFetch(status = 201) {
  const calls: string[] = [];
  const fetcher = (async (input: RequestInfo | URL) => {
    calls.push(String(input));
    return new Response(null, { status });
  }) as unknown as typeof fetch;
  return { calls, fetcher };
}

describe('supabase config follows the deployment target', () => {
  it('staging (default) uses the staging pair', () => {
    expect(supabaseConfigFor({ ...STAGING, ...PRODUCTION })).toEqual({
      STAGING_SUPABASE_URL: STAGING_SUPABASE_ORIGIN,
      STAGING_SUPABASE_SERVICE_ROLE_KEY: 'staging-key',
    });
  });

  it('production uses the production pair', () => {
    expect(supabaseConfigFor({ APP_ENVIRONMENT: 'production', ...STAGING, ...PRODUCTION })).toEqual({
      STAGING_SUPABASE_URL: PRODUCTION_SUPABASE_ORIGIN,
      STAGING_SUPABASE_SERVICE_ROLE_KEY: 'production-key',
    });
  });

  it('production with no production values never falls back to staging', () => {
    const config = supabaseConfigFor({ APP_ENVIRONMENT: 'production', ...STAGING });
    expect(config.STAGING_SUPABASE_URL).toBeUndefined();
    expect(config.STAGING_SUPABASE_SERVICE_ROLE_KEY).toBeUndefined();
  });
});

describe('free-use store', () => {
  it('writes to the production project when production is the target', async () => {
    const { calls, fetcher } = recordingFetch(201);
    const env: PortAuthEnv = { APP_ENVIRONMENT: 'production', ...STAGING, ...PRODUCTION };
    expect(await consumeFreeToolUse(env, 'parent@example.ca', 'extract-evidence', fetcher)).toBe('granted');
    expect(calls).toHaveLength(1);
    expect(calls[0].startsWith(PRODUCTION_SUPABASE_ORIGIN)).toBe(true);
  });

  it('refuses to write when production is the target but its values are missing, and never touches staging', async () => {
    const { calls, fetcher } = recordingFetch(201);
    const env: PortAuthEnv = { APP_ENVIRONMENT: 'production', ...STAGING };
    await expect(consumeFreeToolUse(env, 'parent@example.ca', 'extract-evidence', fetcher)).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });
});

describe('session gate fails closed for production with missing values', () => {
  it('does not call the staging project when production is the target and its values are missing', async () => {
    const { calls, fetcher } = recordingFetch(200);
    const request = new Request('https://example.test/api/x', {
      method: 'POST',
      headers: { 'x-ps-session': '0f8e6f0e-5555-4a4b-9c3d-123456789abc' },
    });
    const env: PortAuthEnv = { APP_ENVIRONMENT: 'production', ...STAGING };
    const result = await requirePortSession(request, env, {}, {
      fetcher,
      authenticate: (async () => ({ status: 'verified', uid: 'uid-p', email: null, emailVerified: true })) as never,
    });
    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(503);
    expect(calls.some((url) => url.startsWith(STAGING_SUPABASE_ORIGIN))).toBe(false);
  });
});
