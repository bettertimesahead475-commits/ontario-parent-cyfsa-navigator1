import { normalizeSupabaseKey } from '../functions/api/_supabase-key';

export const ANALYZER_RECOVERY_WINDOW_HOURS = 24;
const PAGE_SIZE = 25;
const WINDOW_MS = ANALYZER_RECOVERY_WINDOW_HOURS * 60 * 60 * 1000;
const JOB_PATTERN = '[A-Za-z0-9_-]{8,128}';
const HASH = '[0-9a-f]{64}';
const MATTER = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const KEY = new RegExp(`^(?:${JOB_PATTERN}\\.json|inputs/${JOB_PATTERN}\\.json|checkpoints/${JOB_PATTERN}/[a-z][A-Za-z0-9]{0,40}\\.json|assessment_sources/${HASH}/${MATTER}/${HASH}\\.json)$`);
const UUID = new RegExp(`^${MATTER}$`);

export interface AnalyzerRetentionEnv {
  ANALYZER_RETENTION_MODE?: string;
  ANALYZER_RETENTION_STARTED_AT?: string;
  ANALYZER_RETENTION_PROJECT_REF?: string;
  STAGING_SUPABASE_URL?: string;
  STAGING_SUPABASE_SERVICE_ROLE_KEY?: string;
}
interface Candidate { object_name: string; object_id: string; last_modified: string; created_at: string }
export interface RetentionOutcome { mode: 'off' | 'dry-run' | 'apply'; eligible: number; removed: number }
const isoInstant = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;

function activatedAt(value?: string): number {
  if (!value || !isoInstant.test(value)) throw new Error('RETENTION_START_NOT_CONFIGURED');
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || new Date(ms).toISOString() !== value.replace(/(?<!\.\d{3})Z$/, '.000Z')) {
    throw new Error('RETENTION_START_NOT_CONFIGURED');
  }
  return ms;
}
function configured(env: AnalyzerRetentionEnv, now: number) {
  const ref = env.ANALYZER_RETENTION_PROJECT_REF;
  if (!ref || !/^[a-z0-9]{20}$/.test(ref)) throw new Error('RETENTION_TARGET_NOT_CONFIGURED');
  const base = `https://${ref}.supabase.co`;
  if (env.STAGING_SUPABASE_URL?.replace(/\/$/, '') !== base) throw new Error('RETENTION_TARGET_MISMATCH');
  const key = normalizeSupabaseKey(env.STAGING_SUPABASE_SERVICE_ROLE_KEY);
  if (!key) throw new Error('RETENTION_CREDENTIAL_NOT_CONFIGURED');
  const since = activatedAt(env.ANALYZER_RETENTION_STARTED_AT);
  if (since > now) throw new Error('RETENTION_START_IN_FUTURE');
  return { base, since, headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' } };
}
function validateRows(rows: unknown, since: number, now: number): Candidate[] {
  if (!Array.isArray(rows) || rows.length > PAGE_SIZE) throw new Error('RETENTION_CANDIDATES_INVALID');
  const names = new Set<string>();
  for (const row of rows) {
    if (!row || typeof row !== 'object' || typeof row.object_name !== 'string' ||
      !KEY.test(row.object_name) || !UUID.test(row.object_id) || names.has(row.object_name) ||
      typeof row.created_at !== 'string' || typeof row.last_modified !== 'string') throw new Error('RETENTION_CANDIDATES_INVALID');
    const created = Date.parse(row.created_at);
    const modified = Date.parse(row.last_modified);
    if (!Number.isFinite(created) || !Number.isFinite(modified) || creationOutOfScope(created, modified, since, now)) {
      throw new Error('RETENTION_CANDIDATES_INVALID');
    }
    names.add(row.object_name);
  }
  return rows as Candidate[];
}
function creationOutOfScope(created: number, modified: number, since: number, now: number): boolean {
  return created < since || modified < created || modified > now - WINDOW_MS;
}

export async function runAnalyzerStorageRetention(
  env: AnalyzerRetentionEnv,
  fetcher: typeof fetch = fetch,
  now = Date.now(),
): Promise<RetentionOutcome> {
  const mode = env.ANALYZER_RETENTION_MODE;
  if (mode !== 'dry-run' && mode !== 'apply') return { mode: 'off', eligible: 0, removed: 0 };
  const { base, since, headers } = configured(env, now);
  const snapshot = async (): Promise<Candidate[]> => {
    const res = await fetcher(base + '/rest/v1/rpc/navigator_analysis_storage_expiry_candidates', {
      method: 'POST', headers, redirect: 'manual', signal: AbortSignal.timeout(8000),
      body: JSON.stringify({ p_since: new Date(since).toISOString(), p_limit: PAGE_SIZE }),
    });
    if (!res.ok) throw new Error('RETENTION_DISCOVERY_FAILED');
    return validateRows(await res.json(), since, now);
  };
  const expired = await snapshot();
  if (mode === 'dry-run' || !expired.length) return { mode, eligible: expired.length, removed: 0 };
  // Recheck identities/timestamps and the database lease/age filter before the destructive request.
  const final = new Map((await snapshot()).map(row => [row.object_name, row]));
  const unchanged = expired.filter(row => {
    const next = final.get(row.object_name);
    return !!next && next.object_id === row.object_id && next.last_modified === row.last_modified && next.created_at === row.created_at;
  });
  if (!unchanged.length) return { mode, eligible: expired.length, removed: 0 };
  const names = unchanged.map(row => row.object_name);
  const res = await fetcher(base + '/storage/v1/object/analysis_jobs', {
    method: 'DELETE', headers, redirect: 'manual', signal: AbortSignal.timeout(10000),
    body: JSON.stringify({ prefixes: names }),
  });
  if (!res.ok) throw new Error('RETENTION_DELETE_FAILED');
  const result = await res.json();
  // The Storage API returns rows for removed files. Confirm every requested name, without logging paths.
  const removed = new Set(Array.isArray(result) ? result.map(row => row?.name) : []);
  if (removed.size !== names.length || !names.every(name => removed.has(name))) throw new Error('RETENTION_DELETE_NOT_FULLY_CONFIRMED');
  return { mode, eligible: expired.length, removed: names.length };
}
