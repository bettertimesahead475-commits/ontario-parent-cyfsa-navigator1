/**
 * Cloudflare routes for matter access grants.
 *
 * Off by default: returns 404 unless MATTER_ACCESS_ENABLED is exactly "true", and it is checked before any
 * dependency is built. Identity comes only from the verified Firebase token. Routes:
 *   POST /api/matter-access/matters/{matterId}/grants   owner invites one verified-email recipient; the invitation
 *                                                       is sent by the transactional outbox, never returned here
 *   POST /api/matter-access/accept                      verified recipient accepts with the token from the email
 *   POST /api/matter-access/grants/{grantId}/revoke     owner revokes a grant
 *   GET  /api/matter-access/matters/{matterId}/events   access event log (OWNER: all; REVIEWER: its own events)
 *
 * If the invitation email cannot be queued, the new grant is revoked and the owner gets an error, so no
 * invitation exists that nobody can use.
 */
import { verifyFirebaseRequest } from '../_auth-check';
import { normalizeApiKey } from '../_supabase-key';
import { enqueueTransactionalEmail, type OutboxEnv, type EnqueueItem } from '../_email-outbox';
import { persistentRateLimitDecision, persistentRateLimitResponse, type PersistentRateLimitEnv } from '../_persistent-rate-limit';
import {
  acceptMatterGrant,
  createMatterGrant,
  listMatterAccessEvents,
  MatterAccessError,
  RpcError,
  revokeMatterGrant,
  type RpcFn,
} from '../_matter-access-grants';

interface Env extends PersistentRateLimitEnv {
  MATTER_ACCESS_ENABLED?: string;
  FIREBASE_PROJECT_ID?: string;
  STAGING_SUPABASE_URL?: string;
  STAGING_SUPABASE_SERVICE_ROLE_KEY?: string;
}

interface Dependencies {
  fetcher?: typeof fetch;
  authenticate?: typeof verifyFirebaseRequest;
  rpc?: RpcFn;
  enqueue?: (item: EnqueueItem) => Promise<boolean>;
}

const MAX_BODY_BYTES = 4096;
const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
const fail = (status: number, code: string) => json({ error: code }, status);

/** PostgREST RPC call with the service role. Redirects and slow answers fail closed. */
export function supabaseRpc(env: Env, fetcher: typeof fetch): RpcFn {
  const key = normalizeApiKey(env.STAGING_SUPABASE_SERVICE_ROLE_KEY) ?? '';
  return async (name, body) => {
    if (!env.STAGING_SUPABASE_URL || !key) throw new Error('ACCESS_DATABASE_UNAVAILABLE');
    const url = new URL('/rest/v1/rpc/' + name, env.STAGING_SUPABASE_URL);
    const res = await fetcher(url.toString(), {
      method: 'POST',
      headers: { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    });
    const text = await res.text();
    if (!res.ok) {
      let message = '';
      try { message = String((JSON.parse(text) as { message?: unknown }).message ?? ''); } catch { /* not JSON */ }
      throw new RpcError(message);
    }
    return text ? JSON.parse(text) : null;
  };
}

async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) throw new MatterAccessError(413, 'BODY_TOO_LARGE');
  if (!text) return {};
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new MatterAccessError(400, 'INVALID_JSON'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new MatterAccessError(400, 'INVALID_BODY');
  return parsed as Record<string, unknown>;
}

function queryNumber(url: URL, name: string, fallback: number): number {
  const raw = url.searchParams.get(name);
  if (raw === null) return fallback;
  if (!/^\d{1,12}$/.test(raw)) throw new MatterAccessError(400, 'INVALID_' + name.toUpperCase());
  return Number(raw);
}

export async function handleMatterAccess(request: Request, env: Env, deps: Dependencies = {}): Promise<Response> {
  // Off by default: nothing is built and nothing is revealed while the flag is not exactly "true".
  if (env.MATTER_ACCESS_ENABLED !== 'true') return fail(404, 'NOT_FOUND');
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api\/matter-access\/?/, '').split('/').filter(Boolean);
  const isEvents = request.method === 'GET' && path.length === 3 && path[0] === 'matters' && path[2] === 'events';
  if (request.method !== 'POST' && !isEvents) {
    return new Response(JSON.stringify({ error: 'METHOD_NOT_ALLOWED' }), {
      status: 405, headers: { Allow: 'POST, GET', 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    });
  }

  try {
    const identity = await (deps.authenticate || verifyFirebaseRequest)(request, env);
    if (identity.status === 'denied') return fail(401, 'SIGN_IN_REQUIRED');
    if (identity.status !== 'verified') return fail(503, 'AUTH_UNAVAILABLE');

    const rpc = deps.rpc ?? supabaseRpc(env, deps.fetcher || fetch);

    if (isEvents) {
      const page = await listMatterAccessEvents(rpc, {
        firebaseUid: identity.uid,
        matterId: path[1],
        afterSequence: queryNumber(url, 'after', 0),
        limit: queryNumber(url, 'limit', 100),
      });
      return json(page);
    }

    const body = await readJsonBody(request);

    if (path.length === 3 && path[0] === 'matters' && path[2] === 'grants') {
      const limited = await persistentRateLimitDecision(env, 'matterGrantCreate', 'uid:' + identity.uid, { fetcher: deps.fetcher });
      if (limited.allowed === false) return persistentRateLimitResponse(limited);
      const created = await createMatterGrant(rpc, {
        firebaseUid: identity.uid,
        matterId: path[1],
        recipientEmail: body.recipientEmail,
        expiresInDays: body.expiresInDays,
      });
      const queued = await (deps.enqueue ?? ((item) => enqueueTransactionalEmail(env as unknown as OutboxEnv, item, deps.fetcher || fetch)))({
        kind: 'matter_invitation',
        dedupeKey: created.grant.id,
        email: created.grant.recipientEmail,
        data: { expiresAt: created.grant.expiresAt },
        accessCode: created.rawToken,
      });
      if (!queued) {
        // No email, no invitation: the grant is withdrawn so nobody holds a token that was never delivered.
        await revokeMatterGrant(rpc, { firebaseUid: identity.uid, grantId: created.grant.id });
        return fail(503, 'INVITATION_EMAIL_UNAVAILABLE');
      }
      return json({ grant: { id: created.grant.id, matterId: created.grant.matterId, status: created.grant.status, expiresAt: created.grant.expiresAt, emailQueued: true } }, 201);
    }

    if (path.length === 1 && path[0] === 'accept') {
      const limited = await persistentRateLimitDecision(env, 'matterGrantAccept', 'uid:' + identity.uid, { fetcher: deps.fetcher });
      if (limited.allowed === false) return persistentRateLimitResponse(limited);
      const accepted = await acceptMatterGrant(rpc, {
        rawToken: body.token,
        claims: { uid: identity.uid, email: identity.email, emailVerified: identity.emailVerified },
      });
      return json({ matterId: accepted.matterId });
    }

    if (path.length === 3 && path[0] === 'grants' && path[2] === 'revoke') {
      const revoked = await revokeMatterGrant(rpc, { firebaseUid: identity.uid, grantId: path[1] });
      return json({ status: 'REVOKED', membershipRemoved: revoked.membershipRemoved });
    }
    return fail(404, 'NOT_FOUND');
  } catch (error) {
    if (error instanceof MatterAccessError) return fail(error.status, error.code);
    return fail(500, 'MATTER_ACCESS_FAILED');
  }
}

export const onRequest = (context: { request: Request; env: Env }) => handleMatterAccess(context.request, context.env);
