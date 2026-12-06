/**
 * End-to-end synthetic tests for isolated staging job creation with the real entitlement path (issue #248).
 *
 * Real: the published Pages entry point, the Firebase verifier (RS256 signature, audience, issuer, expiry), the
 * durable job helpers, the paid-session reader, the reservation and release contracts, and the credit RPC transport.
 * Synthetic: a fake Supabase and Google key endpoint installed as the global fetch. Any request outside the isolated
 * origin or the Google key host is recorded as a live-routing attempt, and the test fails if one occurs.
 * No provider, no paid inference, no live resource.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetJwksCacheForTests } from '../functions/api/_auth-check';
import { deriveIsolatedJobId } from '../functions/api/_isolated-staging-jobs';
import { reserveIsolatedEntitlement } from '../functions/api/_isolated-staging-entitlement';
import { onRequestPost } from '../functions/api/isolated-staging/jobs';

const ISOLATED = 'https://isolatedfixture000000000000.supabase.co';
const LIVE_A = 'https://nxfhvebzzobegubefcda.supabase.co';
const LIVE_B = 'https://qboidsfpjuxeqtfotryj.supabase.co';
const ISOLATED_PROJECT = 'isolated-staging-test';
const LIVE_PROJECT = 'cyfsa-live-project';
const UID = 'user_e2e_owner';
const SESSION = '0f8fad5b-d9cb-469b-a6e7-1a2b3c4d5e6f';
const KEY = 'e2e-request-key-001';
const SYNTHETIC_KEY = 'synthetic-not-a-secret';
const KID = 'e2e-key';
const GOOGLE_KEY_HOST = 'www.googleapis.com';

type Call = { origin: string; path: string; method: string; body: unknown };

class FakeBackend {
  calls: Call[] = [];
  liveAttempts: string[] = [];
  jobs = new Map<string, Record<string, unknown>>();
  objects = new Map<string, unknown>();
  /** One reservation per request id. released=false means held, so a second claim is in progress. */
  reservations = new Map<string, { id: string; released: boolean }>();
  sessionRow: Record<string, unknown> | null = null;
  failStorageWrite = false;
  failJobCreate = false;
  redirectPaidReserveTo: string | null = null;
  jwksDown = false;
  private seq = 0;

  constructor(private readonly jwks: unknown) {
    this.sessionRow = {
      id: SESSION,
      firebase_uid: UID,
      tier: 'Basic',
      issued_at: new Date(Date.now() - 3600_000).toISOString(),
      expires_at: new Date(Date.now() + 30 * 86400_000).toISOString(),
      revoked_at: null,
    };
  }

  rpcCalls(name: string): Call[] {
    return this.calls.filter((c) => c.path === `/rest/v1/rpc/${name}`);
  }

  handle = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
    const url = new URL(href);
    if (url.hostname === GOOGLE_KEY_HOST) {
      if (this.jwksDown) return new Response('down', { status: 503 });
      return Response.json(this.jwks, { headers: { 'cache-control': 'max-age=3600' } });
    }
    if (url.origin !== ISOLATED) {
      this.liveAttempts.push(url.origin);
      throw new Error('LIVE ROUTING ATTEMPT (synthetic fake)');
    }
    const method = init?.method ?? 'GET';
    let body: unknown = null;
    if (typeof init?.body === 'string') { try { body = JSON.parse(init.body); } catch { body = init.body; } }
    this.calls.push({ origin: url.origin, path: url.pathname, method, body });

    if (url.pathname.startsWith('/rest/v1/rpc/')) return this.rpc(url.pathname.slice('/rest/v1/rpc/'.length), (body ?? {}) as Record<string, unknown>);
    if (url.pathname === '/rest/v1/navigator_paid_sessions') {
      const row = this.sessionRow;
      const match = row && url.searchParams.get('id') === 'eq.' + row.id && url.searchParams.get('firebase_uid') === 'eq.' + row.firebase_uid;
      return Response.json(match ? [row] : []);
    }
    if (url.pathname.startsWith('/storage/v1/object/')) return this.storage(url, method, body);
    return new Response('not found', { status: 404 });
  };

  private rpc(name: string, args: Record<string, unknown>): Response {
    switch (name) {
      case 'analyzer_get_job':
        return Response.json(this.jobs.get(String(args.p_job_id)) ?? null);
      case 'analyzer_create_job': {
        if (this.failJobCreate) return Response.json({ code: 'XX000', message: 'synthetic failure' }, { status: 500 });
        const jobId = String(args.p_job_id);
        if (this.jobs.has(jobId)) return Response.json({ code: '23505', message: 'duplicate' }, { status: 409 });
        const record = Object.fromEntries(Object.entries(args).map(([k, v]) => [k.replace(/^p_/, ''), v]));
        const created = { ...record, status: 'queued' };
        this.jobs.set(jobId, created);
        return Response.json(created);
      }
      case 'paid_reserve_credit': {
        const request = String(args.p_request);
        if (this.redirectPaidReserveTo) return new Response(null, { status: 307, headers: { Location: this.redirectPaidReserveTo } });
        const held = this.reservations.get(request);
        if (held && !held.released) return Response.json({ status: 'in_progress' });
        const id = `res_${request}_${++this.seq}`;
        this.reservations.set(request, { id, released: false });
        return Response.json({ status: 'reserved', reservation_id: id });
      }
      case 'paid_release_credit': {
        const held = this.reservations.get(String(args.p_request));
        if (held && held.id === args.p_reservation_id && !held.released) {
          held.released = true;
          return Response.json({ status: 'released' });
        }
        return Response.json({ status: 'noop' });
      }
      case 'paid_finalize_credit':
        return Response.json({ status: 'consumed' });
      // Platform daily paid cap (takeCapUnit) uses the free scan counters as a generic capped counter.
      case 'free_reserve_scan':
        return Response.json({ status: 'reserved', reservation_id: `free_res_${String(args.p_uid)}_${'0'.repeat(32)}` });
      case 'free_finalize_scan':
        return Response.json({ status: 'consumed' });
      default:
        return new Response(JSON.stringify({ code: 'PGRST202', message: 'unknown synthetic rpc ' + name }), { status: 404 });
    }
  }

  private storage(url: URL, method: string, body: unknown): Response {
    let rest = url.pathname.slice('/storage/v1/object/'.length).replace(/^authenticated\//, '');
    rest = rest.slice(rest.indexOf('/') + 1); // drop the bucket segment
    const key = rest.split('/').map(decodeURIComponent).join('/');
    if (method === 'POST') {
      if (this.failStorageWrite) return new Response('synthetic storage failure', { status: 500 });
      if (this.objects.has(key)) return Response.json({ statusCode: '409', error: 'Duplicate' }, { status: 400 });
      this.objects.set(key, body);
      return Response.json({ Key: key }, { status: 200 });
    }
    if (!this.objects.has(key)) return Response.json({ statusCode: '404', error: 'NoSuchKey' }, { status: 400 });
    return Response.json(this.objects.get(key));
  }
}

const segment = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');

let pair: CryptoKeyPair;
let jwks: unknown;
let backend: FakeBackend;

beforeAll(async () => {
  pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const publicJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  jwks = { keys: [{ ...publicJwk, kid: KID, alg: 'RS256', use: 'sig' }] };
});

/** A real RS256 Firebase-shaped ID token signed by the fixture key. */
async function mintToken(uid: string, project: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = segment({ alg: 'RS256', kid: KID, typ: 'JWT' });
  const payload = segment({
    aud: project,
    iss: `https://securetoken.google.com/${project}`,
    sub: uid,
    iat: now - 30,
    auth_time: now - 60,
    exp: now + 3600,
  });
  const input = `${header}.${payload}`;
  const signature = Buffer.from(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, new TextEncoder().encode(input))).toString('base64url');
  return `${input}.${signature}`;
}

const env = (extra: Record<string, unknown> = {}) => ({
  ISOLATED_STAGING_JOBS_ENABLED: 'true',
  APP_ENVIRONMENT: 'staging',
  ISOLATED_STAGING_DATABASE_ORIGIN: ISOLATED,
  STAGING_SUPABASE_URL: ISOLATED,
  STAGING_SUPABASE_SERVICE_ROLE_KEY: SYNTHETIC_KEY,
  ISOLATED_FIREBASE_PROJECT_ID: ISOLATED_PROJECT,
  ISOLATED_JOBS_QUEUE_BINDING: { send: vi.fn(async () => ({})) },
  ...extra,
});
const queueSend = (e: ReturnType<typeof env>) => (e.ISOLATED_JOBS_QUEUE_BINDING as { send: ReturnType<typeof vi.fn> }).send;

const post = (body: unknown, token: string | null) =>
  new Request('https://pages.test/api/isolated-staging/jobs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: JSON.stringify(body),
  });

const docBody = (extra: Record<string, unknown> = {}) => ({
  requestKey: KEY,
  mode: 'fast',
  documentText: 'Synthetic case note for the isolated staging entitlement test.',
  fileName: 'synthetic.txt',
  sessionId: SESSION,
  ...extra,
});

beforeEach(() => {
  resetJwksCacheForTests();
  backend = new FakeBackend(jwks);
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => backend.handle(input, init));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('happy path with a real signed token and a verified paid session (issue #248)', () => {
  it('creates one job, reserves one credit on the isolated database, and enqueues only the opaque ID', async () => {
    const e = env();
    const token = await mintToken(UID, ISOLATED_PROJECT);
    const res = await onRequestPost({ request: post(docBody(), token), env: e as never });
    expect(res.status).toBe(202);
    const jobId = await deriveIsolatedJobId(UID, KEY);
    expect(await res.json()).toMatchObject({ status: 'queued', jobId, idempotent: false });

    const job = backend.jobs.get(jobId);
    expect(job).toMatchObject({ owner_uid: UID, session_id: SESSION, owner_bypass: false, status: 'queued' });
    expect(job?.reservation_id).toMatch(/^res_/);
    expect(backend.objects.get(`inputs/${jobId}.json`)).toMatchObject({ documentText: docBody().documentText });

    const reserve = backend.rpcCalls('paid_reserve_credit');
    expect(reserve).toHaveLength(1);
    expect(reserve[0].body).toMatchObject({ p_session: SESSION, p_request: jobId, p_granted: 3, p_scope: 'total' });
    expect(queueSend(e).mock.calls).toEqual([[{ version: 1, jobId }]]);
  });

  it('every database request stays on the isolated origin, and no live origin is contacted', async () => {
    const e = env();
    await onRequestPost({ request: post(docBody(), await mintToken(UID, ISOLATED_PROJECT)), env: e as never });
    expect(backend.liveAttempts).toEqual([]);
    expect(backend.calls.length).toBeGreaterThan(0);
    expect(backend.calls.every((c) => c.origin === ISOLATED)).toBe(true);
    // The production key and production hosts never appear in any call.
    const everything = JSON.stringify(backend.calls);
    expect(everything).not.toContain(LIVE_A);
    expect(everything).not.toContain(LIVE_B);
  });

  it('a retry with the same key re-enqueues the queued job and does not reserve a second credit', async () => {
    const e = env();
    const token = await mintToken(UID, ISOLATED_PROJECT);
    await onRequestPost({ request: post(docBody(), token), env: e as never });
    const retry = await onRequestPost({ request: post(docBody(), token), env: e as never });
    expect(retry.status).toBe(202);
    expect(await retry.json()).toMatchObject({ idempotent: true });
    expect(backend.rpcCalls('paid_reserve_credit')).toHaveLength(1);
    expect(queueSend(e).mock.calls.length).toBe(2);
  });
});

describe('duplicate claims (issue #248)', () => {
  it('a reservation already held for this job is refused with 409, creates nothing, and releases nothing', async () => {
    const jobId = await deriveIsolatedJobId(UID, KEY);
    backend.reservations.set(jobId, { id: 'res_held_elsewhere', released: false });
    const e = env();
    const res = await onRequestPost({ request: post(docBody(), await mintToken(UID, ISOLATED_PROJECT)), env: e as never });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'DUPLICATE_CLAIM', retryable: false });
    expect(backend.jobs.has(jobId)).toBe(false);
    expect(backend.objects.has(`inputs/${jobId}.json`)).toBe(false);
    expect(queueSend(e)).not.toHaveBeenCalled();
    expect(backend.rpcCalls('paid_release_credit')).toHaveLength(0);
    // The other claimant's reservation is still held.
    expect(backend.reservations.get(jobId)).toEqual({ id: 'res_held_elsewhere', released: false });
  });
});

describe('release on failure (issue #248)', () => {
  it('an input write failure releases the reservation, and the retry reserves again and succeeds', async () => {
    const jobId = await deriveIsolatedJobId(UID, KEY);
    const token = await mintToken(UID, ISOLATED_PROJECT);
    const e = env();
    backend.failStorageWrite = true;
    const failed = await onRequestPost({ request: post(docBody(), token), env: e as never });
    expect(failed.status).toBe(503);
    expect(await failed.json()).toMatchObject({ code: 'ISOLATED_STORE_UNAVAILABLE', retryable: true });
    expect(backend.jobs.has(jobId)).toBe(false);
    const released = backend.rpcCalls('paid_release_credit');
    expect(released).toHaveLength(1);
    expect(released[0].body).toMatchObject({ p_session: SESSION, p_request: jobId });
    expect(backend.reservations.get(jobId)?.released).toBe(true);

    backend.failStorageWrite = false;
    const retry = await onRequestPost({ request: post(docBody(), token), env: e as never });
    expect(retry.status).toBe(202);
    expect(backend.rpcCalls('paid_reserve_credit')).toHaveLength(2);
    expect(backend.jobs.get(jobId)).toMatchObject({ status: 'queued' });
  });

  it('a job insert failure releases the reservation, and the retry reuses the stored identical input', async () => {
    const jobId = await deriveIsolatedJobId(UID, KEY);
    const token = await mintToken(UID, ISOLATED_PROJECT);
    const e = env();
    backend.failJobCreate = true;
    const failed = await onRequestPost({ request: post(docBody(), token), env: e as never });
    expect(failed.status).toBe(503);
    expect(backend.jobs.has(jobId)).toBe(false);
    expect(backend.reservations.get(jobId)?.released).toBe(true);
    expect(backend.objects.has(`inputs/${jobId}.json`)).toBe(true);

    backend.failJobCreate = false;
    const retry = await onRequestPost({ request: post(docBody(), token), env: e as never });
    expect(retry.status).toBe(202);
    expect(backend.jobs.get(jobId)).toMatchObject({ owner_uid: UID, status: 'queued' });
  });

  it('a same-key retry with different input is a 409 conflict, the stored input is not overwritten, and the reservation is released', async () => {
    const jobId = await deriveIsolatedJobId(UID, KEY);
    const token = await mintToken(UID, ISOLATED_PROJECT);
    const e = env();
    backend.failJobCreate = true;
    await onRequestPost({ request: post(docBody(), token), env: e as never });
    backend.failJobCreate = false;
    const original = backend.objects.get(`inputs/${jobId}.json`);

    const conflicting = await onRequestPost({
      request: post(docBody({ documentText: 'A different document under the same key.' }), token),
      env: e as never,
    });
    expect(conflicting.status).toBe(409);
    expect(await conflicting.json()).toMatchObject({ code: 'JOB_CONFLICT', retryable: false });
    expect(backend.objects.get(`inputs/${jobId}.json`)).toEqual(original);
    expect(backend.jobs.has(jobId)).toBe(false);
    expect(backend.reservations.get(jobId)?.released).toBe(true);
  });

  it('an unknown paid session is refused before any reservation, and leaves nothing behind', async () => {
    const e = env();
    const res = await onRequestPost({ request: post(docBody({ sessionId: '00000000-0000-4000-8000-000000000000' }), await mintToken(UID, ISOLATED_PROJECT)), env: e as never });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'SESSION_INVALID' });
    expect(backend.rpcCalls('paid_reserve_credit')).toHaveLength(0);
    expect(backend.jobs.size).toBe(0);
    expect(queueSend(e)).not.toHaveBeenCalled();
  });
});

describe('verifier outage (issue #248)', () => {
  it('a Google key outage is a retryable 503 AUTH_UNAVAILABLE, not a 401, and no database call is made', async () => {
    backend.jwksDown = true;
    const e = env();
    const res = await onRequestPost({ request: post(docBody(), await mintToken(UID, ISOLATED_PROJECT)), env: e as never });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: 'AUTH_UNAVAILABLE', retryable: true });
    expect(backend.calls).toEqual([]);
    expect(backend.jobs.size).toBe(0);
  });
});

describe('no live routing (issue #248)', () => {
  it('a redirect from the paid-credit RPC to a live origin is refused: nothing is reserved, created or contacted', async () => {
    backend.redirectPaidReserveTo = LIVE_A;
    const e = env();
    const res = await onRequestPost({ request: post(docBody(), await mintToken(UID, ISOLATED_PROJECT)), env: e as never });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: 'ENTITLEMENT_UNAVAILABLE', retryable: true });
    expect(backend.liveAttempts).toEqual([]);
    expect(backend.jobs.size).toBe(0);
    expect(queueSend(e)).not.toHaveBeenCalled();
  });

  it('a token minted for the live Firebase project is refused before any database or key call', async () => {
    const e = env();
    const res = await onRequestPost({ request: post(docBody(), await mintToken(UID, LIVE_PROJECT)), env: e as never });
    expect(res.status).toBe(401);
    expect(backend.calls).toEqual([]);
    expect(backend.liveAttempts).toEqual([]);
  });

  it('a free-trial request without a verified paid session makes no credit call at all', async () => {
    const e = env();
    const res = await onRequestPost({ request: post(docBody({ sessionId: undefined }), await mintToken(UID, ISOLATED_PROJECT)), env: e as never });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'FREE_TRIAL_NOT_ENABLED', retryable: false });
    expect(backend.calls.filter((c) => /^\/rest\/v1\/rpc\/(paid_|free_)/.test(c.path))).toEqual([]);
    expect(backend.jobs.size).toBe(0);
  });
});

describe('entitlement scope (issue #248)', () => {
  it('refuses a live origin, a production label, a production key or an empty key before any call', async () => {
    const base = { APP_ENVIRONMENT: 'staging', STAGING_SUPABASE_URL: ISOLATED, STAGING_SUPABASE_SERVICE_ROLE_KEY: SYNTHETIC_KEY, origin: ISOLATED };
    const cases = [
      { ...base, origin: LIVE_A, STAGING_SUPABASE_URL: LIVE_A },
      { ...base, APP_ENVIRONMENT: 'production' },
      { ...base, PRODUCTION_SUPABASE_URL: LIVE_B },
      { ...base, STAGING_SUPABASE_SERVICE_ROLE_KEY: '' },
    ];
    for (const scoped of cases) {
      await expect(reserveIsolatedEntitlement({
        uid: UID,
        jobId: 'job_aaaaaaaaaaaaaaaaaaaaaaaa',
        sessionId: SESSION,
        analysisType: 'quick',
        env: scoped as never,
        fetcher: fetch,
      })).rejects.toThrow(/scope refused/);
    }
    expect(backend.calls).toEqual([]);
  });
});
