/**
 * Request handler for matter access grants, shared by the three Pages catch-all routes that serve the paths the
 * existing frontend already calls (ProfessionalAccessPanel and AcceptInvitation):
 *   POST /api/matters/{matterId}/access-grants     owner invites one verified-email recipient
 *   POST /api/access-invitations/accept            verified recipient accepts with the token from the link
 *   POST /api/access-grants/{grantId}/revoke       owner revokes a grant
 *   GET  /api/matters/{matterId}/access-events     access event log (OWNER: all; REVIEWER: its own events)
 *
 * Off by default: returns 404 unless MATTER_ACCESS_ENABLED is exactly "true", and that check runs before any
 * dependency is built. Identity comes only from the verified Firebase token.
 *
 * The owner's create response carries the invitation token, because the existing panel shows the link to the
 * owner to copy. The same link is also queued by email through the transactional outbox. If the email cannot be
 * queued, the grant still exists, and the response says emailQueued: false so the owner can share the link.
 */
import { verifyFirebaseRequest } from './_auth-check';
import { normalizeApiKey } from './_supabase-key';
import { resolveSupabaseTarget, type SupabaseTargetEnv } from './_supabase-target';
import { enqueueTransactionalEmail, type OutboxEnv, type EnqueueItem } from './_email-outbox';
import { persistentRateLimitDecision, persistentRateLimitResponse, type PersistentRateLimitEnv } from './_persistent-rate-limit';
import {
  acceptMatterGrant,
  createMatterGrant,
  listMatterAccessEvents,
  MatterAccessError,
  RpcError,
  revokeMatterGrant,
  type RpcFn,
} from './_matter-access-grants';

export interface MatterAccessEnv extends PersistentRateLimitEnv, SupabaseTargetEnv {
  MATTER_ACCESS_ENABLED?: string;
  FIREBASE_PROJECT_ID?: string;
}

export interface MatterAccessDependencies {
  fetcher?: typeof fetch;
  authenticate?: typeof verifyFirebaseRequest;
  rpc?: RpcFn;
  enqueue?: (item: EnqueueItem) => Promise<boolean>;
}

const MAX_BODY_BYTES = 4096;
const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
const fail = (status: number, code: string) => json({ error: code }, status);

type Operation = 'create' | 'accept' | 'revoke' | 'events';
const ROUTES: Array<{ method: 'GET' | 'POST'; pattern: RegExp; op: Operation; params: number }> = [
  { method: 'POST', pattern: /^\/api\/matters\/([^/]+)\/access-grants\/?$/, op: 'create', params: 1 },
  { method: 'POST', pattern: /^\/api\/access-invitations\/accept\/?$/, op: 'accept', params: 0 },
  { method: 'POST', pattern: /^\/api\/access-grants\/([^/]+)\/revoke\/?$/, op: 'revoke', params: 1 },
  { method: 'GET', pattern: /^\/api\/matters\/([^/]+)\/access-events\/?$/, op: 'events', params: 1 },
];

/** PostgREST RPC call with the service role. Redirects and slow answers fail closed. */
export function supabaseRpc(env: MatterAccessEnv, fetcher: typeof fetch): RpcFn {
  const target = resolveSupabaseTarget(env);
  const key = normalizeApiKey(target.serviceRoleKey);
  return async (name, body) => {
    if (!target.url || !key) throw new Error('ACCESS_DATABASE_UNAVAILABLE');
    const url = new URL('/rest/v1/rpc/' + name, target.url);
    const res = await fetcher(url.toString(), {
      method: 'POST',
      headers: { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      // Workers reject redirect:'error'; manual never follows redirects and non-2xx fails closed below.
      redirect: 'manual',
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

export async function handleMatterAccess(request: Request, env: MatterAccessEnv, deps: MatterAccessDependencies = {}): Promise<Response> {
  if (env.MATTER_ACCESS_ENABLED !== 'true') return fail(404, 'NOT_FOUND');
  const url = new URL(request.url);

  let matched: { op: Operation; params: string[] } | null = null;
  let methodMismatch: string[] = [];
  for (const route of ROUTES) {
    const m = route.pattern.exec(url.pathname);
    if (!m) continue;
    if (route.method === request.method) { matched = { op: route.op, params: m.slice(1, 1 + route.params) }; break; }
    methodMismatch.push(route.method);
  }
  if (!matched) {
    if (methodMismatch.length) {
      return new Response(JSON.stringify({ error: 'METHOD_NOT_ALLOWED' }), {
        status: 405, headers: { Allow: methodMismatch.join(', '), 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      });
    }
    return fail(404, 'NOT_FOUND');
  }

  try {
    const identity = await (deps.authenticate || verifyFirebaseRequest)(request, env);
    if (identity.status === 'denied') return fail(401, 'SIGN_IN_REQUIRED');
    if (identity.status !== 'verified') return fail(503, 'AUTH_UNAVAILABLE');
    const rpc = deps.rpc ?? supabaseRpc(env, deps.fetcher || fetch);
    const [param] = matched.params;

    if (matched.op === 'events') {
      const page = await listMatterAccessEvents(rpc, {
        firebaseUid: identity.uid,
        matterId: param,
        afterSequence: queryNumber(url, 'after', 0),
        limit: queryNumber(url, 'limit', 100),
      });
      return json(page);
    }

    const body = await readJsonBody(request);

    if (matched.op === 'create') {
      const limited = await persistentRateLimitDecision(env, 'matterGrantCreate', 'uid:' + identity.uid, { fetcher: deps.fetcher });
      if (limited.allowed === false) return persistentRateLimitResponse(limited);
      const created = await createMatterGrant(rpc, {
        firebaseUid: identity.uid,
        matterId: param,
        recipientEmail: body.recipientEmail,
        expiresInDays: body.expiresInDays,
      });
      let emailQueued = false;
      try {
        const enqueue = deps.enqueue ?? ((item: EnqueueItem) => enqueueTransactionalEmail(env as unknown as OutboxEnv, item, deps.fetcher || fetch));
        emailQueued = await enqueue({
          kind: 'matter_invitation',
          dedupeKey: created.grant.id,
          email: created.grant.recipientEmail,
          data: { expiresAt: created.grant.expiresAt },
          accessCode: created.rawToken,
        });
      } catch {
        emailQueued = false;
      }
      return json({
        invitationToken: created.rawToken,
        grant: { id: created.grant.id, matterId: created.grant.matterId, status: created.grant.status, expiresAt: created.grant.expiresAt, recipientEmail: created.grant.recipientEmail },
        emailQueued,
      }, 201);
    }

    if (matched.op === 'accept') {
      const limited = await persistentRateLimitDecision(env, 'matterGrantAccept', 'uid:' + identity.uid, { fetcher: deps.fetcher });
      if (limited.allowed === false) return persistentRateLimitResponse(limited);
      const accepted = await acceptMatterGrant(rpc, {
        rawToken: body.token,
        claims: { uid: identity.uid, email: identity.email, emailVerified: identity.emailVerified },
      });
      return json({ matterId: accepted.matterId });
    }

    const revoked = await revokeMatterGrant(rpc, { firebaseUid: identity.uid, grantId: param });
    return json({ status: 'REVOKED', membershipRemoved: revoked.membershipRemoved });
  } catch (error) {
    if (error instanceof MatterAccessError) return fail(error.status, error.code);
    return fail(500, 'MATTER_ACCESS_FAILED');
  }
}
