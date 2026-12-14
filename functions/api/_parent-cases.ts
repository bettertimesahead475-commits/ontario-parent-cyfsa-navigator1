/**
 * Native Cloudflare runtime for the parent case workspace (create, list, rename).
 *
 * Mirrors api/services/matters.ts and api/lifecycleRoutes.ts on the Express side:
 *  - identity comes only from the verified Firebase token; no browser field selects the account;
 *  - the account row is resolved (created as an inactive-by-default-safe `parent` if missing) with
 *    ON CONFLICT DO NOTHING so privileged or suspended rows are never overwritten;
 *  - matters are created through the reviewed SQL function create_navigator_matter_with_owner,
 *    which writes the matter and its OWNER membership atomically;
 *  - every read and update is scoped to the account's OWNER membership, so one account cannot see
 *    or rename another account's matter (cross-matter isolation).
 * Database access uses the same staging-named project and service-role key as the other native
 * routes. No migration is run here.
 */
import { verifyFirebaseRequest } from './_auth-check';
import { normalizeApiKey } from './_supabase-key';
import { resolveSupabaseTarget } from './_supabase-target';

export interface CaseEnv {
  FIREBASE_PROJECT_ID?: string;
  STAGING_SUPABASE_URL?: string;
  STAGING_SUPABASE_SERVICE_ROLE_KEY?: string;
}

interface Deps {
  fetcher?: typeof fetch;
  authenticate?: typeof verifyFirebaseRequest;
}

export const PARENT_CASE_CLIENT_NAME = 'My cases';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What a failed database call reported: the HTTP status, the SQLSTATE/PostgREST code and a raised application token. */
export interface DatabaseErrorDetail {
  readonly status: number;
  readonly code: string | null;
  readonly message: string | null;
}

export class CaseError extends Error {
  constructor(readonly status: number, readonly code: string, message?: string, readonly detail?: DatabaseErrorDetail) {
    super(message ?? code);
  }
}

async function databaseErrorDetail(res: Response): Promise<DatabaseErrorDetail> {
  let body: unknown = null;
  try { body = JSON.parse(await res.text()); } catch { /* not JSON */ }
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
  const code = typeof b.code === 'string' && /^(?:[0-9A-Z]{5}|PGRST\d{3})$/.test(b.code) ? b.code : null;
  // Only a raised token such as MEMORY_CONFLICT is kept: free-text database messages can quote row data.
  const message = typeof b.message === 'string' && /^[A-Z][A-Z_]{2,39}$/.test(b.message) ? b.message : null;
  return { status: res.status, code, message };
}

const NO_STORE = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: NO_STORE });

function requireTitle(value: unknown): string {
  if (typeof value !== 'string') throw new CaseError(400, 'INVALID_REQUEST', 'A case name is required.');
  const title = value.trim();
  if (title.length < 1 || title.length > 200) {
    throw new CaseError(400, 'INVALID_REQUEST', 'A case name must be between 1 and 200 characters.');
  }
  return title;
}

interface Account { id: string; status: string; primary_role: string }

export interface CaseMatter {
  id: string;
  accountId: string;
  clientId: string;
  title: string;
  description: string | null;
  createdAt: string;
  updatedAt: string;
}

function mapMatter(row: any): CaseMatter {
  return {
    id: row.id,
    accountId: row.account_id,
    clientId: row.client_id,
    title: row.title,
    description: row.description ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Thin PostgREST client. Any non-2xx answer is reported without database detail. */
export function createRest(env: CaseEnv, fetcher: typeof fetch) {
  const base = resolveSupabaseTarget(env).url;
  const key = normalizeApiKey(resolveSupabaseTarget(env).serviceRoleKey) ?? '';
  if (!base || !key) throw new CaseError(503, 'CASE_DATABASE_UNAVAILABLE');
  return async function rest(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', pathWithQuery: string, body?: unknown, prefer?: string): Promise<any> {
    const headers: Record<string, string> = { apikey: key, Authorization: 'Bearer ' + key, Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (prefer) headers.Prefer = prefer;
    const res = await fetcher(new URL('/rest/v1/' + pathWithQuery, base).toString(), {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      // Workers reject redirect:'error' on this upstream. Manual never follows a redirect,
      // and non-2xx responses below are still rejected without forwarding any credentials.
      redirect: 'manual',
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new CaseError(503, 'CASE_DATABASE_UNAVAILABLE', undefined, await databaseErrorDetail(res));
    if (res.status === 204) return null;
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  };
}

export type Rest = ReturnType<typeof createRest>;

/** Resolves the verified caller to an active account. Never trusts browser-supplied identity. */
export async function resolveActiveAccount(rest: Rest, uid: string, email: string | null): Promise<Account> {
  const lookup = () => rest('GET', `accounts?select=id,status,primary_role&firebase_uid=eq.${encodeURIComponent(uid)}&limit=2`);
  let rows = (await lookup()) as Account[];
  if (!Array.isArray(rows)) throw new CaseError(503, 'CASE_DATABASE_UNAVAILABLE');
  if (rows.length === 0) {
    // ON CONFLICT DO NOTHING: a concurrent first request, or a privileged existing row, is never changed here.
    await rest('POST', 'accounts?on_conflict=firebase_uid', [{ firebase_uid: uid, primary_role: 'parent', email }],
      'resolution=ignore-duplicates,return=minimal');
    rows = (await lookup()) as Account[];
  }
  if (!Array.isArray(rows) || rows.length !== 1 || rows[0].status !== 'active') {
    throw new CaseError(403, 'ACCOUNT_UNAVAILABLE', 'Your account is not available for case work.');
  }
  return rows[0];
}

/** The one client that parents' cases are filed under. Parents never see or choose it. */
async function ensureDefaultClient(rest: Rest, accountId: string): Promise<string> {
  const name = encodeURIComponent(PARENT_CASE_CLIENT_NAME);
  const rows = await rest('GET', `clients?select=id&account_id=eq.${accountId}&name=eq.${name}&order=created_at.asc&limit=1`);
  if (Array.isArray(rows) && rows[0]?.id) return rows[0].id as string;
  const created = await rest('POST', 'clients?select=id', { account_id: accountId, name: PARENT_CASE_CLIENT_NAME },
    'return=representation');
  const row = Array.isArray(created) ? created[0] : created;
  if (!row?.id) throw new CaseError(503, 'CASE_DATABASE_UNAVAILABLE');
  return row.id as string;
}

/** Create a case. Returns the matter; the caller never supplies a client or account identifier. */
export async function createParentCase(rest: Rest, uid: string, email: string | null, rawTitle: unknown): Promise<CaseMatter> {
  const title = requireTitle(rawTitle);
  const account = await resolveActiveAccount(rest, uid, email);
  const clientId = await ensureDefaultClient(rest, account.id);
  const row = await rest('POST', 'rpc/create_navigator_matter_with_owner', {
    p_firebase_uid: uid,
    p_primary_role: account.primary_role,
    p_client_id: clientId,
    p_title: title,
    p_description: null,
    p_email: email,
  });
  const matter = Array.isArray(row) ? row[0] : row;
  if (!matter?.id) throw new CaseError(503, 'CASE_DATABASE_UNAVAILABLE');
  return mapMatter(matter);
}

/** Cases the account owns. Cases shared to others as REVIEWER are not listed here. */
export async function listParentCases(rest: Rest, uid: string, email: string | null) {
  const account = await resolveActiveAccount(rest, uid, email);
  const rows = await rest('GET',
    `navigator_matter_members?select=matter_id,role,navigator_matters(id,title,created_at,updated_at)&account_id=eq.${account.id}&role=eq.OWNER&limit=1000`);
  if (!Array.isArray(rows)) throw new CaseError(503, 'CASE_DATABASE_UNAVAILABLE');
  const items = rows
    .filter((r: any) => r.navigator_matters)
    .map((r: any) => ({
      id: r.matter_id as string,
      title: r.navigator_matters.title as string,
      createdAt: r.navigator_matters.created_at as string,
      updatedAt: r.navigator_matters.updated_at as string,
    }));
  return { items, next: null };
}

/** Rename a case the account owns. Ownership is checked by OWNER membership before the write. */
export async function renameParentCase(rest: Rest, uid: string, email: string | null, matterId: string, rawTitle: unknown): Promise<CaseMatter> {
  if (!UUID.test(matterId)) throw new CaseError(404, 'CASE_NOT_FOUND', 'Case not found.');
  const title = requireTitle(rawTitle);
  const account = await resolveActiveAccount(rest, uid, email);
  const owned = await rest('GET',
    `navigator_matter_members?select=matter_id&matter_id=eq.${matterId}&account_id=eq.${account.id}&role=eq.OWNER&limit=2`);
  if (!Array.isArray(owned) || owned.length !== 1) throw new CaseError(404, 'CASE_NOT_FOUND', 'Case not found.');
  const updated = await rest('PATCH', `navigator_matters?id=eq.${matterId}&account_id=eq.${account.id}&select=*`,
    { title, updated_at: new Date().toISOString() }, 'return=representation');
  const row = Array.isArray(updated) ? updated[0] : null;
  if (!row?.id) throw new CaseError(503, 'CASE_DATABASE_UNAVAILABLE');
  return mapMatter(row);
}

/** Shared envelope: authenticate first, then check configuration, then run the action. */
export async function run(request: Request, env: CaseEnv, deps: Deps, action: (rest: Rest, uid: string, email: string | null) => Promise<unknown>, status = 200): Promise<Response> {
  try {
    const identity = await (deps.authenticate || verifyFirebaseRequest)(request, env);
    if (identity.status !== 'verified') {
      return json({ code: 'SIGN_IN_REQUIRED', error: 'Sign in to use your cases.' }, identity.status === 'denied' ? 401 : 503);
    }
    const rest = createRest(env, deps.fetcher || fetch);
    return json(await action(rest, identity.uid, identity.email), status);
  } catch (error) {
    if (error instanceof CaseError) {
      return json({ code: error.code, error: error.message === error.code ? 'Case request could not be completed.' : error.message }, error.status);
    }
    return json({ code: 'CASE_REQUEST_FAILED', error: 'Case request could not be completed.' }, 503);
  }
}

export function handleCreateCase(request: Request, env: CaseEnv, deps: Deps = {}): Promise<Response> {
  return readBodyThen(request, (rest, uid, email, body) => createParentCase(rest, uid, email, body?.title).then(matter => ({ matter })), env, deps, 201);
}

export function handleListCases(request: Request, env: CaseEnv, deps: Deps = {}): Promise<Response> {
  return run(request, env, deps, (rest, uid, email) => listParentCases(rest, uid, email));
}

export function handleRenameCase(request: Request, env: CaseEnv, matterId: string, deps: Deps = {}): Promise<Response> {
  return readBodyThen(request, (rest, uid, email, body) => renameParentCase(rest, uid, email, matterId, body?.title).then(matter => ({ matter })), env, deps, 200);
}

async function readBodyThen(
  request: Request,
  action: (rest: Rest, uid: string, email: string | null, body: any) => Promise<unknown>,
  env: CaseEnv,
  deps: Deps,
  status: number,
): Promise<Response> {
  let body: any;
  try {
    body = await request.json();
  } catch {
    return json({ code: 'INVALID_REQUEST', error: 'A JSON request body is required.' }, 400);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return json({ code: 'INVALID_REQUEST', error: 'A JSON request body is required.' }, 400);
  }
  return run(request, env, deps, (rest, uid, email) => action(rest, uid, email, body), status);
}
