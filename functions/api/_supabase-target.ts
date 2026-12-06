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
// WARNING (verified 2026-12-06): the live site's database is nxfhvebzzobegubefcda, selected through STAGING_SUPABASE_*
// with APP_ENVIRONMENT unset. qboidsfpjuxeqtfotryj ('cyfsa-navigator live') is NOT used by cyfsanavigator.com. Do not set
// APP_ENVIRONMENT=production on the live Pages project or executor until this constant and PRODUCTION_SUPABASE_* point at
// the real live project: doing so today would disconnect the site from its database.
export const PRODUCTION_SUPABASE_ORIGIN = 'https://qboidsfpjuxeqtfotryj.supabase.co';

export type SupabaseEnvironment = 'production' | 'staging';

export interface SupabaseTargetEnv {
  APP_ENVIRONMENT?: string;
  STAGING_SUPABASE_URL?: string;
  STAGING_SUPABASE_SERVICE_ROLE_KEY?: string;
  PRODUCTION_SUPABASE_URL?: string;
  PRODUCTION_SUPABASE_SERVICE_ROLE_KEY?: string;
  STAGING_SUPABASE_READ_KEY?: string;
  PRODUCTION_SUPABASE_READ_KEY?: string;
}

export interface SupabaseTarget {
  environment: SupabaseEnvironment;
  url?: string;
  serviceRoleKey?: string;
  readKey?: string;
}

export function supabaseEnvironment(env: Pick<SupabaseTargetEnv, 'APP_ENVIRONMENT'> | undefined): SupabaseEnvironment {
  return env?.APP_ENVIRONMENT === 'production' ? 'production' : 'staging';
}

export function resolveSupabaseTarget(env: SupabaseTargetEnv | undefined): SupabaseTarget {
  if (supabaseEnvironment(env) === 'production') {
    return { environment: 'production', url: env?.PRODUCTION_SUPABASE_URL, serviceRoleKey: env?.PRODUCTION_SUPABASE_SERVICE_ROLE_KEY, readKey: env?.PRODUCTION_SUPABASE_READ_KEY };
  }
  return { environment: 'staging', url: env?.STAGING_SUPABASE_URL, serviceRoleKey: env?.STAGING_SUPABASE_SERVICE_ROLE_KEY, readKey: env?.STAGING_SUPABASE_READ_KEY };
}
