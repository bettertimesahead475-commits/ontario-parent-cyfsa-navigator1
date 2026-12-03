/**
 * Selects which Supabase project a Cloudflare deployment talks to.
 *
 * APP_ENVIRONMENT=production selects PRODUCTION_SUPABASE_URL and
 * PRODUCTION_SUPABASE_SERVICE_ROLE_KEY. Any other value (including unset)
 * keeps the existing STAGING_SUPABASE_* behaviour, so staging is unchanged.
 *
 * Fail-closed rules:
 * - Production never falls back to staging credentials, and staging never
 *   falls back to production credentials.
 * - Secret values are never logged or returned from this module.
 */

export const STAGING_SUPABASE_ORIGIN = 'https://nxfhvebzzobegubefcda.supabase.co';
export const PRODUCTION_SUPABASE_ORIGIN = 'https://qboidsfpjuxeqtfotryj.supabase.co';

export type SupabaseEnvironment = 'production' | 'staging';

export interface SupabaseTargetEnv {
  APP_ENVIRONMENT?: string;
  STAGING_SUPABASE_URL?: string;
  STAGING_SUPABASE_SERVICE_ROLE_KEY?: string;
  PRODUCTION_SUPABASE_URL?: string;
  PRODUCTION_SUPABASE_SERVICE_ROLE_KEY?: string;
}

export interface SupabaseTarget {
  environment: SupabaseEnvironment;
  url?: string;
  serviceRoleKey?: string;
}

export function supabaseEnvironment(env: Pick<SupabaseTargetEnv, 'APP_ENVIRONMENT'> | undefined): SupabaseEnvironment {
  return env?.APP_ENVIRONMENT === 'production' ? 'production' : 'staging';
}

export function resolveSupabaseTarget(env: SupabaseTargetEnv | undefined): SupabaseTarget {
  if (supabaseEnvironment(env) === 'production') {
    return { environment: 'production', url: env?.PRODUCTION_SUPABASE_URL, serviceRoleKey: env?.PRODUCTION_SUPABASE_SERVICE_ROLE_KEY };
  }
  return { environment: 'staging', url: env?.STAGING_SUPABASE_URL, serviceRoleKey: env?.STAGING_SUPABASE_SERVICE_ROLE_KEY };
}

/**
 * For the analyzer queue consumer. Downstream modules still read the
 * STAGING_SUPABASE_* names, so in production those names are set to the
 * production pair. Missing production values become undefined (never the
 * staging values), so the consumer fails closed rather than writing to staging.
 */
export function withResolvedSupabaseTarget<T extends SupabaseTargetEnv>(env: T): T {
  if (supabaseEnvironment(env) !== 'production') return env;
  return {
    ...env,
    STAGING_SUPABASE_URL: env.PRODUCTION_SUPABASE_URL,
    STAGING_SUPABASE_SERVICE_ROLE_KEY: env.PRODUCTION_SUPABASE_SERVICE_ROLE_KEY,
  };
}
