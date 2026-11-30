import { afterEach, describe, expect, it, vi } from 'vitest';
import * as authCheck from '../../functions/api/_auth-check';
import { processOutbox, type OutboxRow } from '../../functions/api/_email-outbox';
import { gmailMailer, sealPayload } from '../../functions/api/_mailer';
import { handleAdminRequest } from '../../functions/api/admin/[[path]]';

const adminEnv = {
  FIREBASE_PROJECT_ID: 'synthetic-project',
  ADMIN_EMAILS: 'admin@example.test',
  ADMIN_UIDS: 'synthetic-admin',
};
const dbEnv = {
  STAGING_SUPABASE_URL: 'https://db.example.test',
  STAGING_SUPABASE_SERVICE_ROLE_KEY: 'synthetic-service-role',
};
const now = new Date('2026-12-01T12:00:00Z');
const drain = () => new Request('https://app.example.test/api/admin/email-outbox/process', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
});
const history = () => new Request('https://app.example.test/api/admin/email-outbox');

afterEach(() => vi.restoreAllMocks());

describe('transactional email release gates', () => {
  it('denies history and drain to anonymous users and verified customers without touching storage or sending mail', async () => {
    const fetcher = vi.fn<typeof fetch>();
    expect((await handleAdminRequest(history(), adminEnv, { fetcher })).status).toBe(401);
    expect((await handleAdminRequest(drain(), adminEnv, { fetcher })).status).toBe(401);

    vi.spyOn(authCheck, 'verifyFirebaseRequest').mockResolvedValue({
      status: 'verified', uid: 'synthetic-customer', email: 'parent@example.test', emailVerified: true,
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const request of [history(), drain()]) {
      const response = await handleAdminRequest(request, adminEnv, { fetcher });
      expect(response.status).toBe(403);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toMatchObject({ code: 'ADMIN_REQUIRED' });
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([undefined, 'false', 'TRUE'])('refuses the authenticated drain with flag %s', async (flag) => {
    vi.spyOn(authCheck, 'verifyFirebaseRequest').mockResolvedValue({
      status: 'verified', uid: 'synthetic-admin', email: 'admin@example.test', emailVerified: true,
    });
    const fetcher = vi.fn<typeof fetch>();
    const response = await handleAdminRequest(drain(), { ...adminEnv, TRANSACTIONAL_EMAIL_ENABLED: flag }, { fetcher });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'EMAIL_DISABLED' });
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe('transactional email provider outcomes', () => {
  async function stubSend(reply: () => Response) {
    const env = {
      ...dbEnv, TRANSACTIONAL_EMAIL_ENABLED: 'true', TRANSACTIONAL_EMAIL_ALLOWLIST: '@example.test',
      TRANSACTIONAL_EMAIL_PAYLOAD_KEY: Buffer.alloc(32, 42).toString('base64'),
      GMAIL_SENDER_ADDRESS: 'sender@example.test', GMAIL_OAUTH_CLIENT_ID: 'synthetic-client',
      GMAIL_OAUTH_CLIENT_SECRET: 'synthetic-secret', GMAIL_OAUTH_REFRESH_TOKEN: 'synthetic-refresh',
    };
    const row: OutboxRow = {
      id: 'synthetic-access-row', kind: 'access_code', dedupe_key: 'PS-FIXTURE', payment_reference: 'PS-FIXTURE',
      recipient_email: 'parent@example.test', template_data: { amount: 10, reference: 'PS-FIXTURE' },
      secret_payload: await sealPayload(env, 'ABCD-EFGH-JKMN', 'access_code:PS-FIXTURE'),
      status: 'pending', attempts: 0, next_attempt_at: now.toISOString(),
    };
    const send = vi.fn(reply);
    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.href === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'synthetic-token' });
      if (url.href === 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send') return send();
      if (url.origin === dbEnv.STAGING_SUPABASE_URL && url.pathname === '/rest/v1/access_codes') {
        return Response.json([{ id: 'synthetic-live-code' }]);
      }
      if (url.origin === dbEnv.STAGING_SUPABASE_URL && url.pathname === '/rest/v1/transactional_email_outbox') {
        if (init?.method === 'PATCH') {
          if (url.searchParams.get('status') !== `eq.${row.status}`) return Response.json([]);
          Object.assign(row, JSON.parse(String(init.body)));
          return Response.json([row]);
        }
        const cutoff = url.searchParams.get('next_attempt_at')?.slice('lte.'.length);
        if (url.searchParams.get('status') === 'eq.pending' && row.status === 'pending' && cutoff && row.next_attempt_at <= cutoff) {
          return Response.json([row]);
        }
        return Response.json([]);
      }
      throw new Error(`Unexpected stub request: ${url.origin}${url.pathname}`);
    };
    return { drainAt: (at: Date) => processOutbox(env, gmailMailer(env, fetcher), fetcher, at), row, send };
  }

  it('does not retry when Gmail might have received the request but no HTTP response is available', async () => {
    const stub = await stubSend(() => { throw new Error('Synthetic response connection loss'); });
    expect(await stub.drainAt(now)).toMatchObject({ unknown: 1, retrying: 0 });
    expect(stub.row.status).toBe('unknown');
    await stub.drainAt(new Date(now.getTime() + 60 * 60_000));
    expect(stub.send).toHaveBeenCalledTimes(1);
  });

  it.each(['truncated JSON', '{}'])('quarantines Gmail HTTP 200 without a confirmed send ID (%s)', async (body) => {
    const stub = await stubSend(() => new Response(body, { status: 200 }));
    expect(stub.row.secret_payload).toEqual(expect.any(String));
    expect(await stub.drainAt(now)).toMatchObject({ sent: 0, failed: 0, unknown: 1, retrying: 0 });
    expect(stub.row).toMatchObject({
      status: 'unknown', secret_payload: null, attempts: 1, last_error: 'GMAIL_UNCONFIRMED_RESPONSE',
    });
    await stub.drainAt(new Date(now.getTime() + 60 * 60_000));
    expect(stub.send).toHaveBeenCalledTimes(1);
  });

  it.each([
    { status: 429, header: '300', retryAt: now.getTime() + 347_000 },
    { status: 503, header: new Date(now.getTime() + 901_000).toUTCString(), retryAt: now.getTime() + 901_000 },
  ])('waits for Gmail Retry-After on HTTP $status before retrying a sealed code', async ({ status, header, retryAt }) => {
    const stub = await stubSend(() => Response.json({ id: 'synthetic-accepted' }));
    stub.send.mockReturnValueOnce(new Response(null, { status, headers: { 'Retry-After': header } }));
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now.getTime() + 47_000);
    try {
      expect(await stub.drainAt(now)).toMatchObject({ sent: 0, retrying: 1, unknown: 0 });
    } finally {
      clock.mockRestore();
    }
    expect(stub.row).toMatchObject({
      status: 'pending', attempts: 1, secret_payload: expect.any(String),
      next_attempt_at: new Date(retryAt).toISOString(), last_error: `GMAIL_${status}`,
    });
    expect(await stub.drainAt(new Date(retryAt - 1))).toMatchObject({ sent: 0, retrying: 0 });
    expect(stub.send).toHaveBeenCalledTimes(1);
    expect(await stub.drainAt(new Date(retryAt))).toMatchObject({ sent: 1, retrying: 0 });
    expect(stub.row).toMatchObject({ status: 'sent', attempts: 2, secret_payload: null });
    await stub.drainAt(new Date(retryAt + 60 * 60_000));
    expect(stub.send).toHaveBeenCalledTimes(2);
  });
});
