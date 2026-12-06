import { describe, expect, it, vi } from 'vitest';
import {
  ACCESS_LIFECYCLE_CONTRACT,
  acceptMatterGrant,
  createMatterGrant,
  MatterAccessError,
  RpcError,
  revokeMatterGrant,
  sha256Hex,
  type RpcFn,
} from '../../functions/api/_matter-access-grants';
import { handleMatterAccess } from '../../functions/api/_matter-access-handler';

const MATTER = '44444444-4444-4444-8444-444444444444';
const GRANT = '88888888-8888-4888-8888-888888888888';
const ENABLED = { MATTER_ACCESS_ENABLED: 'true' };
const VERIFIED = { uid: 'uid-pro', email: 'Pro@Example.test', emailVerified: true };

/** A fake RPC: the contract answers, other calls return the scripted value or throw the scripted error. */
function fakeRpc(script: Record<string, unknown | Error> = {}) {
  const calls: Array<{ name: string; body: Record<string, unknown> }> = [];
  const rpc: RpcFn = async (name, body) => {
    calls.push({ name, body });
    if (name === 'navigator_matter_access_lifecycle_contract_v4') {
      return script.contract === undefined ? ACCESS_LIFECYCLE_CONTRACT : script.contract;
    }
    const answer = script[name];
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { rpc, calls };
}

const createdRow = (over: Record<string, unknown> = {}) => ({
  id: GRANT, matter_id: MATTER, status: 'PENDING', expires_at: '2027-01-01T00:00:00Z', recipient_email: 'pro@example.test', ...over,
});

describe('create: owner invitation', () => {
  it('sends only the digest of a fresh raw token and returns the raw token once', async () => {
    const { rpc, calls } = fakeRpc({ create_recipient_bound_matter_grant: createdRow() });
    const out = await createMatterGrant(rpc, { firebaseUid: 'uid-owner', matterId: MATTER, recipientEmail: 'Pro@Example.test' });
    const create = calls.find((c) => c.name === 'create_recipient_bound_matter_grant')!;
    expect(create.body.p_token_digest).toBe(await sha256Hex(out.rawToken));
    expect(JSON.stringify(create.body)).not.toContain(out.rawToken);
    expect(create.body.p_recipient_email).toBe('pro@example.test');
    expect(create.body.p_expires_in_days).toBe(7);
    expect(out.rawToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('refuses a bad matter id, expiry or recipient before any database call', async () => {
    for (const input of [
      { matterId: 'not-a-uuid', recipientEmail: 'pro@example.test' },
      { matterId: MATTER, recipientEmail: 'pro@example.test', expiresInDays: 0 },
      { matterId: MATTER, recipientEmail: 'pro@example.test', expiresInDays: 366 },
      { matterId: MATTER, recipientEmail: 'no-at-sign' },
    ]) {
      const { rpc, calls } = fakeRpc({ create_recipient_bound_matter_grant: createdRow() });
      await expect(createMatterGrant(rpc, { firebaseUid: 'uid-owner', ...input, expiresInDays: input.expiresInDays })).rejects.toBeInstanceOf(MatterAccessError);
      expect(calls).toHaveLength(0);
    }
  });

  it('refuses to create anything when the database contract version differs', async () => {
    const { rpc, calls } = fakeRpc({ contract: 'navigator_matter_access_lifecycle_v3', create_recipient_bound_matter_grant: createdRow() });
    await expect(createMatterGrant(rpc, { firebaseUid: 'uid-owner', matterId: MATTER, recipientEmail: 'pro@example.test' }))
      .rejects.toMatchObject({ status: 503, code: 'ACCESS_CONTRACT_UNAVAILABLE' });
    expect(calls.map((c) => c.name)).not.toContain('create_recipient_bound_matter_grant');
  });

  it('maps a non-owner attempt to 403 without leaking database text', async () => {
    const { rpc } = fakeRpc({ create_recipient_bound_matter_grant: new RpcError('NOT_OWNER: secret detail') });
    await expect(createMatterGrant(rpc, { firebaseUid: 'uid-other', matterId: MATTER, recipientEmail: 'pro@example.test' }))
      .rejects.toMatchObject({ status: 403, code: 'NOT_OWNER' });
  });

  it('fails closed when the database returns a grant bound to a different recipient', async () => {
    const { rpc } = fakeRpc({ create_recipient_bound_matter_grant: createdRow({ recipient_email: 'someone@else.test' }) });
    await expect(createMatterGrant(rpc, { firebaseUid: 'uid-owner', matterId: MATTER, recipientEmail: 'pro@example.test' }))
      .rejects.toMatchObject({ status: 500, code: 'GRANT_CREATE_FAILED' });
  });
});

describe('accept: verified recipient only', () => {
  it('refuses an unverified email before any database call', async () => {
    const { rpc, calls } = fakeRpc({ accept_recipient_bound_matter_grant: { outcome: 'ACCEPTED', matter_id: MATTER } });
    await expect(acceptMatterGrant(rpc, { rawToken: 'a'.repeat(43), claims: { ...VERIFIED, emailVerified: false } }))
      .rejects.toMatchObject({ status: 403, code: 'EMAIL_NOT_VERIFIED' });
    expect(calls).toHaveLength(0);
  });

  it('sends the verified email from the token claims, never from the request', async () => {
    const { rpc, calls } = fakeRpc({ accept_recipient_bound_matter_grant: { outcome: 'ACCEPTED', matter_id: MATTER } });
    const out = await acceptMatterGrant(rpc, { rawToken: 'a'.repeat(43), claims: VERIFIED });
    expect(out.matterId).toBe(MATTER);
    const accept = calls.find((c) => c.name === 'accept_recipient_bound_matter_grant')!;
    expect(accept.body).toMatchObject({ p_firebase_uid: 'uid-pro', p_verified_email: 'pro@example.test', p_email_verified: true });
  });

  it('maps a non-recipient, expired, already-used or owner attempt to fixed errors', async () => {
    const cases: Array<[string, number, string]> = [
      ['INVALID_TOKEN', 400, 'INVALID_TOKEN'],
      ['INVALID_STATE', 409, 'INVITATION_NOT_PENDING'],
      ['EXPIRED_TOKEN', 410, 'INVITATION_EXPIRED'],
      ['OWNER_CANNOT_ACCEPT', 403, 'OWNER_CANNOT_ACCEPT'],
    ];
    for (const [message, status, code] of cases) {
      const { rpc } = fakeRpc({ accept_recipient_bound_matter_grant: new RpcError(message) });
      await expect(acceptMatterGrant(rpc, { rawToken: 'a'.repeat(43), claims: VERIFIED })).rejects.toMatchObject({ status, code });
    }
  });

  it('treats an EXPIRED outcome as refused, never as accepted', async () => {
    const { rpc } = fakeRpc({ accept_recipient_bound_matter_grant: { outcome: 'EXPIRED' } });
    await expect(acceptMatterGrant(rpc, { rawToken: 'a'.repeat(43), claims: VERIFIED })).rejects.toMatchObject({ code: 'INVITATION_EXPIRED' });
  });

  it('rejects a malformed token before any database call', async () => {
    const { rpc, calls } = fakeRpc({ accept_recipient_bound_matter_grant: { outcome: 'ACCEPTED', matter_id: MATTER } });
    await expect(acceptMatterGrant(rpc, { rawToken: 'short', claims: VERIFIED })).rejects.toMatchObject({ code: 'INVALID_TOKEN' });
    expect(calls).toHaveLength(0);
  });
});

describe('revoke: owner only', () => {
  it('returns the membership outcome after the database confirms REVOKED', async () => {
    const { rpc, calls } = fakeRpc({ revoke_matter_grant: { grant_id: GRANT, status: 'REVOKED', membership_removed: true } });
    expect(await revokeMatterGrant(rpc, { firebaseUid: 'uid-owner', grantId: GRANT.toUpperCase() })).toEqual({ membershipRemoved: true });
    expect(calls.find((c) => c.name === 'revoke_matter_grant')!.body.p_grant_id).toBe(GRANT);
  });

  it('fails closed when the database does not confirm the revocation', async () => {
    const { rpc } = fakeRpc({ revoke_matter_grant: { grant_id: GRANT, status: 'ACCEPTED', membership_removed: false } });
    await expect(revokeMatterGrant(rpc, { firebaseUid: 'uid-owner', grantId: GRANT })).rejects.toMatchObject({ status: 500, code: 'REVOKE_FAILED' });
  });

  it('maps a missing grant to 404', async () => {
    const { rpc } = fakeRpc({ revoke_matter_grant: new RpcError('GRANT_NOT_FOUND') });
    await expect(revokeMatterGrant(rpc, { firebaseUid: 'uid-owner', grantId: GRANT })).rejects.toMatchObject({ status: 404 });
  });
});

describe('route', () => {
  const req = (path: string, body: unknown = {}, method = 'POST') =>
    new Request('https://example.test' + path, { method, body: method === 'POST' ? JSON.stringify(body) : undefined });
  const verified = async () => ({ status: 'verified' as const, ...VERIFIED });
  const grantsPath = `/api/matters/${MATTER}/access-grants`;

  it('returns 404 and builds nothing while the flag is not exactly "true"', async () => {
    const authenticate = vi.fn(verified);
    const res = await handleMatterAccess(req('/api/access-invitations/accept'), { MATTER_ACCESS_ENABLED: 'TRUE' }, { authenticate });
    expect(res.status).toBe(404);
    expect(authenticate).not.toHaveBeenCalled();
  });

  it('answers 405 with the allowed method when the path exists but the method does not', async () => {
    const res = await handleMatterAccess(req('/api/access-invitations/accept', {}, 'GET'), ENABLED, { authenticate: verified });
    expect(res.status).toBe(405);
    expect(res.headers.get('Allow')).toBe('POST');
    const put = await handleMatterAccess(req(grantsPath, {}, 'PUT'), ENABLED, { authenticate: verified });
    expect(put.status).toBe(405);
  });

  it('returns 404 for a path that is not a matter access route', async () => {
    const res = await handleMatterAccess(req('/api/matters/abc/unknown'), ENABLED, { authenticate: verified, rpc: fakeRpc().rpc });
    expect(res.status).toBe(404);
  });

  it('refuses unauthenticated requests with 401', async () => {
    const res = await handleMatterAccess(req('/api/access-invitations/accept'), ENABLED, { authenticate: async () => ({ status: 'denied' as const }) });
    expect(res.status).toBe(401);
  });

  it('creates the grant, returns the invitation token the existing panel needs, and queues the email', async () => {
    const { rpc, calls } = fakeRpc({ create_recipient_bound_matter_grant: createdRow() });
    const queued: Array<{ kind: string; accessCode?: string; email: string; dedupeKey: string }> = [];
    const res = await handleMatterAccess(req(grantsPath, { recipientEmail: 'pro@example.test' }), ENABLED,
      { authenticate: async () => ({ status: 'verified' as const, uid: 'uid-owner-q', email: null, emailVerified: false }), rpc,
        enqueue: async (item) => { queued.push(item as never); return true; } });
    expect(res.status).toBe(201);
    const body = await res.json() as { invitationToken: string; emailQueued: boolean; grant: Record<string, unknown> };
    expect(body.invitationToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(body.emailQueued).toBe(true);
    expect(body.grant).toMatchObject({ id: GRANT, recipientEmail: 'pro@example.test' });
    expect(JSON.stringify(body.grant)).not.toMatch(/token_digest|rawToken/);
    expect(queued[0]).toMatchObject({ kind: 'matter_invitation', email: 'pro@example.test', dedupeKey: GRANT, accessCode: body.invitationToken });
    const create = calls.find((c) => c.name === 'create_recipient_bound_matter_grant')!;
    expect(create.body.p_token_digest).toBe(await sha256Hex(body.invitationToken));
  });

  it('keeps the grant and reports emailQueued false when the email cannot be queued', async () => {
    const { rpc, calls } = fakeRpc({ create_recipient_bound_matter_grant: createdRow() });
    const res = await handleMatterAccess(req(grantsPath, { recipientEmail: 'pro@example.test' }), ENABLED,
      { authenticate: async () => ({ status: 'verified' as const, uid: 'uid-owner-noq', email: null, emailVerified: false }), rpc,
        enqueue: async () => { throw new Error('outbox down'); } });
    expect(res.status).toBe(201);
    const body = await res.json() as { invitationToken: string; emailQueued: boolean };
    expect(body.emailQueued).toBe(false);
    expect(body.invitationToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(calls.map((c) => c.name)).not.toContain('revoke_matter_grant');
  });

  it('accepts a grant using token claims only, and ignores any identity in the body', async () => {
    const { rpc, calls } = fakeRpc({ accept_recipient_bound_matter_grant: { outcome: 'ACCEPTED', matter_id: MATTER } });
    const res = await handleMatterAccess(req('/api/access-invitations/accept', { token: 'a'.repeat(43), email: 'owner@example.test', uid: 'uid-evil' }),
      ENABLED, { authenticate: verified, rpc });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ matterId: MATTER });
    const accept = calls.find((c) => c.name === 'accept_recipient_bound_matter_grant')!;
    expect(accept.body.p_firebase_uid).toBe('uid-pro');
    expect(accept.body.p_verified_email).toBe('pro@example.test');
  });

  it('revokes a grant through the owner-checked database function', async () => {
    const { rpc } = fakeRpc({ revoke_matter_grant: { grant_id: GRANT, status: 'REVOKED', membership_removed: true } });
    const res = await handleMatterAccess(req(`/api/access-grants/${GRANT}/revoke`, {}), ENABLED, { authenticate: verified, rpc });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'REVOKED', membershipRemoved: true });
  });

  it('serves the event log page through the database reader, with bounded paging', async () => {
    const { rpc, calls } = fakeRpc({ list_matter_access_events: { scope: 'MATTER', events: [{ event_sequence: 1, event_type: 'GRANT_CREATED' }] } });
    const res = await handleMatterAccess(new Request(`https://example.test/api/matters/${MATTER}/access-events?after=0&limit=50`),
      ENABLED, { authenticate: verified, rpc });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ scope: 'MATTER' });
    expect(calls.find((c) => c.name === 'list_matter_access_events')!.body).toMatchObject({ p_firebase_uid: 'uid-pro', p_limit: 50, p_after_sequence: 0 });
    const bad = await handleMatterAccess(new Request(`https://example.test/api/matters/${MATTER}/access-events?limit=9999`), ENABLED, { authenticate: verified, rpc });
    expect(bad.status).toBe(400);
  });

  it('refuses the event log to a caller the database does not authorize', async () => {
    const { rpc } = fakeRpc({ list_matter_access_events: new RpcError('NOT_AUTHORIZED') });
    const res = await handleMatterAccess(new Request(`https://example.test/api/matters/${MATTER}/access-events`), ENABLED, { authenticate: verified, rpc });
    expect(res.status).toBe(403);
  });

  it('rejects a body larger than 4096 bytes before parsing it', async () => {
    const res = await handleMatterAccess(req('/api/access-invitations/accept', { token: 'x'.repeat(5000) }), ENABLED, { authenticate: verified, rpc: fakeRpc().rpc });
    expect(res.status).toBe(413);
  });
});
