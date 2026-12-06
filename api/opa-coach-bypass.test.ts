/**
 * Bypass and entitlement tests for the OPA Coach limits (rag-query, focus "family-advocate").
 *
 * Attacks checked: spoofed forwarding headers, rotating accounts from one IP, forged or unavailable identity, a
 * failed entitlement lookup, switching focus casing to reach a different path, and changing the IP between calls.
 * Also checks the other direction: a verified paid session is never throttled.
 * All dependencies are injected; nothing reaches Firebase, Supabase or a model.
 */
import { describe, expect, it } from 'vitest';
import { handleRagQuery } from '../functions/api/rag-query';

const SESSION_ID = '0f8e6f0e-3333-4a4b-9c3d-123456789abc';
let counter = 0;
const freshIp = () => `bypass-ip-${Date.now()}-${++counter}`;
const ok = async () => ({ text: 'a', model: 'm', durationMs: 1 });

const user = (uid: string) => async () => ({ status: 'verified' as const, uid, email: null, emailVerified: true });
const denied = async () => ({ status: 'denied' as const });
const unavailable = async () => ({ status: 'unavailable' as const });
const paidVerified = async () => ({ status: 'verified' as const, session: { tier: 'Basic' } as never });
const paidDenied = async () => ({ status: 'denied' as const });
const paidUnavailable = async () => ({ status: 'unavailable' as const });

function coach(opts: {
  ip: string;
  headers?: Record<string, string>;
  focus?: string;
  env?: Record<string, string>;
  authenticate?: unknown;
  readPaidSession?: unknown;
}): Promise<Response> {
  const headers: Record<string, string> = { 'content-type': 'application/json', 'cf-connecting-ip': opts.ip, ...(opts.headers || {}) };
  const request = new Request('https://example.test/api/rag-query', {
    method: 'POST',
    headers,
    body: JSON.stringify({ query: 'what is a hearing', focus: opts.focus ?? 'family-advocate', files: [] }),
  });
  return handleRagQuery(request, opts.env || {}, {
    authenticate: (opts.authenticate || denied) as never,
    readPaidSession: (opts.readPaidSession || paidDenied) as never,
    generate: ok as never,
  });
}

describe('IP identity cannot be changed by a client header', () => {
  it('spoofed X-Forwarded-For and X-Real-IP do not reset the IP limit', async () => {
    const ip = freshIp();
    const env = { OPA_COACH_IP_LIMIT: '3' };
    for (let i = 0; i < 3; i++) {
      expect((await coach({ ip, env, headers: { 'x-forwarded-for': `10.0.0.${i}`, 'x-real-ip': `10.1.0.${i}` } })).status).toBe(200);
    }
    const blocked = await coach({ ip, env, headers: { 'x-forwarded-for': '203.0.113.99', 'x-real-ip': '203.0.113.100' } });
    expect(blocked.status).toBe(429);
  });

  it('switching the IP is not a way round the per-account limit', async () => {
    const env = { OPA_COACH_UID_LIMIT: '2', OPA_COACH_IP_LIMIT: '100' };
    const auth = user('uid-switch');
    expect((await coach({ ip: freshIp(), env, authenticate: auth })).status).toBe(200);
    expect((await coach({ ip: freshIp(), env, authenticate: auth })).status).toBe(200);
    expect((await coach({ ip: freshIp(), env, authenticate: auth })).status).toBe(429);
  });
});

describe('rotating accounts cannot escape the IP limit', () => {
  it('many distinct accounts on one IP are capped by the IP limit', async () => {
    const ip = freshIp();
    const env = { OPA_COACH_IP_LIMIT: '3', OPA_COACH_UID_LIMIT: '100' };
    for (let i = 0; i < 3; i++) {
      expect((await coach({ ip, env, authenticate: user(`fresh-${i}`) })).status).toBe(200);
    }
    expect((await coach({ ip, env, authenticate: user('fresh-3') })).status).toBe(429);
  });
});

describe('identity that does not verify is treated as anonymous', () => {
  it('a denied token does not get an account budget and is still counted against the IP', async () => {
    const ip = freshIp();
    const env = { OPA_COACH_IP_LIMIT: '2', OPA_COACH_UID_LIMIT: '100' };
    const headers = { authorization: 'Bearer forged.token.value' };
    expect((await coach({ ip, env, headers, authenticate: denied })).status).toBe(200);
    expect((await coach({ ip, env, headers, authenticate: denied })).status).toBe(200);
    expect((await coach({ ip, env, headers, authenticate: denied })).status).toBe(429);
  });

  it('an unavailable identity service falls back to the IP limit, not to no limit', async () => {
    const ip = freshIp();
    const env = { OPA_COACH_IP_LIMIT: '2' };
    expect((await coach({ ip, env, authenticate: unavailable })).status).toBe(200);
    expect((await coach({ ip, env, authenticate: unavailable })).status).toBe(200);
    expect((await coach({ ip, env, authenticate: unavailable })).status).toBe(429);
  });

  it('a session header without a verified identity is not entitlement and stays limited', async () => {
    const ip = freshIp();
    const env = { OPA_COACH_IP_LIMIT: '2' };
    const headers = { 'x-ps-session': SESSION_ID };
    expect((await coach({ ip, env, headers, authenticate: denied, readPaidSession: paidVerified })).status).toBe(200);
    expect((await coach({ ip, env, headers, authenticate: denied, readPaidSession: paidVerified })).status).toBe(200);
    expect((await coach({ ip, env, headers, authenticate: denied, readPaidSession: paidVerified })).status).toBe(429);
  });
});

describe('a failed entitlement lookup never skips the limits', () => {
  it('paid session denied (wrong account or revoked) stays limited', async () => {
    const ip = freshIp();
    const env = { OPA_COACH_UID_LIMIT: '2', OPA_COACH_IP_LIMIT: '100' };
    const headers = { 'x-ps-session': SESSION_ID };
    const auth = user('uid-denied');
    expect((await coach({ ip, env, headers, authenticate: auth, readPaidSession: paidDenied })).status).toBe(200);
    expect((await coach({ ip, env, headers, authenticate: auth, readPaidSession: paidDenied })).status).toBe(200);
    expect((await coach({ ip, env, headers, authenticate: auth, readPaidSession: paidDenied })).status).toBe(429);
  });

  it('paid session lookup unavailable stays limited (fail closed for the limit, not open)', async () => {
    const ip = freshIp();
    const env = { OPA_COACH_IP_LIMIT: '2' };
    const headers = { 'x-ps-session': SESSION_ID };
    const auth = user('uid-unavail');
    expect((await coach({ ip, env, headers, authenticate: auth, readPaidSession: paidUnavailable })).status).toBe(200);
    expect((await coach({ ip, env, headers, authenticate: auth, readPaidSession: paidUnavailable })).status).toBe(200);
    expect((await coach({ ip, env, headers, authenticate: auth, readPaidSession: paidUnavailable })).status).toBe(429);
  });
});

describe('focus cannot be changed to reach a different path', () => {
  it('a casing or spacing variant of family-advocate is the paid path and needs a session', async () => {
    for (const focus of ['Family-Advocate', 'family-advocate ', 'FAMILY-ADVOCATE']) {
      // No identity and no session: the paid path answers 401 SIGN_IN_REQUIRED, never the free OPA response.
      const res = await coach({ ip: freshIp(), focus });
      expect(res.status, focus).toBe(401);
      expect((await res.json()).code).toBe('SIGN_IN_REQUIRED');
    }
  });
});

describe('verified paid sessions are never throttled', () => {
  it('an entitled user is not limited on the OPA path, even past both limits', async () => {
    const ip = freshIp();
    const env = { OPA_COACH_UID_LIMIT: '2', OPA_COACH_IP_LIMIT: '2' };
    const headers = { 'x-ps-session': SESSION_ID };
    for (let i = 0; i < 6; i++) {
      const res = await coach({ ip, env, headers, authenticate: user('uid-paid'), readPaidSession: paidVerified });
      expect(res.status, `call ${i + 1}`).toBe(200);
    }
  });

  it('an entitled user on a shared IP is not blocked by other users on that IP', async () => {
    const ip = freshIp();
    const env = { OPA_COACH_IP_LIMIT: '2' };
    const headers = { 'x-ps-session': SESSION_ID };
    // Anonymous users exhaust the IP budget first.
    expect((await coach({ ip, env })).status).toBe(200);
    expect((await coach({ ip, env })).status).toBe(200);
    expect((await coach({ ip, env })).status).toBe(429);
    // The paid user on the same IP is still served.
    expect((await coach({ ip, env, headers, authenticate: user('uid-shared'), readPaidSession: paidVerified })).status).toBe(200);
  });

  it('the paid multi-file and paid focus paths are not affected by the OPA limits', async () => {
    const ip = freshIp();
    const env = { OPA_COACH_IP_LIMIT: '1' };
    const headers = { 'x-ps-session': SESSION_ID };
    for (let i = 0; i < 3; i++) {
      const res = await coach({ ip, env, headers, focus: 'evidentiary-auditor', authenticate: user('uid-paid-focus'), readPaidSession: paidVerified });
      expect(res.status, `paid call ${i + 1}`).toBe(200);
    }
  });
});
