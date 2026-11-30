import { existsSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as auth from '../../functions/api/_auth-check';
import { onRequestPost as activate } from '../../functions/api/activate-code';
import { handleAdminRequest } from '../../functions/api/admin/[[path]]';
import { Harness, findPostgrest, localJwt } from './helpers/postgrest-harness';

const url = process.env.CREDIT_PG_URL;
const bin = findPostgrest();
const migrationH = new URL('../../supabase/migrations_pending_approval/payment_partial_refunds.sql', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const pending = (name: string) => read(`../../supabase/migrations_pending_approval/${name}.sql`);
const h = new Harness(url ?? '', `combined_fh_${process.pid}_${Date.now()}`, bin ?? '');
const env = {
  FIREBASE_PROJECT_ID: 'synthetic', SESSION_SECRET: 'synthetic-combined-refund-secret',
  STAGING_SUPABASE_URL: 'https://db.test', STAGING_SUPABASE_SERVICE_ROLE_KEY: localJwt('service_role'),
  TRANSACTIONAL_EMAIL_ENABLED: 'true', TRANSACTIONAL_EMAIL_ALLOWLIST: '@example.test',
  TRANSACTIONAL_EMAIL_PAYLOAD_KEY: Buffer.alloc(32, 42).toString('base64'),
};
describe.skipIf(!url || !bin || !existsSync(migrationH))('F outbox and H refund ledger', () => {
  beforeAll(async () => {
    if (!url || !['localhost', '127.0.0.1'].includes(new URL(url).hostname) ||
        [...new URL(url).searchParams.keys()].some((key) => key !== 'sslmode')) {
      throw new Error('Combined F and H tests require disposable loopback PostgreSQL');
    }
    await h.start([read('./fixtures/live-nxfh-payment-schema.sql'), pending('payments_service_role_review_update')]);
    await h.migrate(read('../../supabase/migrations/20261110004740_preserve_monthly_renewal.sql'), 'access_codes?select=redeemed_session_id&limit=1');
    await h.migrate(pending('access_codes_one_redemption_per_reference'), 'access_codes?select=id&limit=1');
    await h.migrate(`create table public.free_usage (uid text primary key, email text, analyses_used integer not null default 0,
      first_analysis_at timestamptz, last_analysis_at timestamptz);
      grant select, insert, update, delete on public.free_usage to service_role;`, 'free_usage?select=uid&limit=1');
    await h.migrate(pending('paid_credit_reservation_functions'), 'free_usage?select=uid&limit=1');
    await h.migrate(pending('paid_sessions_early_renewal_keeps_credits'), 'navigator_paid_sessions?select=granted_credits&limit=1');
    await h.migrate(pending('create_transactional_email_outbox'), 'transactional_email_outbox?select=id&limit=1');
    await h.migrate(pending('payment_partial_refunds'),
      'rpc/paid_record_refund?p_reference=PS-PROBE&p_amount_cents=1&p_refund_key=&p_actor=&p_reason=&p_full=false&p_dry_run=true');
  }, 30_000);
  afterAll(() => h.stop());

  it.each([false, true])('sends exactly the two ledger refund amounts across concurrent drains (remainder enqueue interrupted: %s)', async (interrupt) => {
    const reference = interrupt ? 'PS-REFCUT1' : 'PS-REFGOOD1';
    const email = 'synthetic@example.test';
    const uid = `synthetic-${reference}`;
    vi.stubGlobal('fetch', h.fetch);
    vi.spyOn(auth, 'verifyFirebaseRequest').mockResolvedValue({ status: 'verified', uid, email, emailVerified: true });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const send = vi.fn(async (_msg: { subject: string; text: string }) => ({ id: 'synthetic-send' }));
    let admin = 0;
    const call = (route: string, body: Record<string, unknown> = {}) => handleAdminRequest(new Request(`https://app.test/api/admin/${route}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }), env, { fetcher: h.fetch, mailer: { send }, now: () => new Date(Date.now() + 1000),
      requireAdmin: async () => ({ admin: { email: 'operator@example.test', uid: `${uid}-admin-${++admin}` } }) });
    try {
      await h.q("insert into payments (plan,amount,reference_number,status,notes,firebase_uid,user_role) values ('Basic',19.99,$1,'pending',$2,$3,'parent')", [reference, `email:${email};uid:${uid}`, uid]);
      const approval = await call('payments/approve', { referenceNumber: reference, amountReceived: 19.99 });
      expect(approval.status).toBe(200);
      const { accessCode } = await approval.json();
      const activation = await activate({ request: new Request('https://app.test/api/activate-code', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: accessCode, email }),
      }), env } as never);
      expect(activation.status).toBe(200);
      const partial = { referenceNumber: reference, amount: 5, idempotencyKey: 'synthetic-partial-key', reason: 'Synthetic partial return' };
      for (const resumed of [false, true]) {
        const response = await call('payments/refund', partial);
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ amount: 5, refundEmailQueued: true, resumed });
      }
      const full = { referenceNumber: reference, reason: 'Synthetic remainder returned' };
      if (interrupt) h.hooks = [(hop, phase) => {
        if (phase === 'before' && hop.method === 'POST' && hop.target === 'transactional_email_outbox' &&
          (hop.body as { kind: string; dedupe_key: string }).kind === 'refund_confirmation' &&
          (hop.body as { dedupe_key: string }).dedupe_key === reference) throw new TypeError('synthetic outbox interruption');
      }];
      const remainder = await call('payments/refund', full);
      expect(remainder.status).toBe(200);
      expect(await remainder.json()).toMatchObject({ amount: 14.99, refundEmailQueued: !interrupt });
      h.hooks = [];
      if (interrupt) {
        expect(await h.q('select amount_cents from navigator_payment_refunds where refund_key = $1', [`${reference}:full`]))
          .toEqual([{ amount_cents: 1499 }]);
        const pendingRemainder = () => h.q('select id from transactional_email_outbox where dedupe_key = $1 and kind = $2',
          [reference, 'refund_confirmation']);
        expect(await pendingRemainder()).toEqual([]);
        const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const ledgerReads = vi.fn(() => { throw new TypeError('Synthetic refund ledger unavailable'); });
        h.hooks = [(hop, phase) => {
          if (phase === 'before' && hop.method === 'GET' && hop.target === 'navigator_payment_refunds' &&
              hop.search.get('refund_key') === `eq.${reference}:full`) ledgerReads();
        }];
        expect((await call('email-outbox/process')).status).toBe(200);
        expect(ledgerReads).toHaveBeenCalledTimes(1);
        expect(warning).toHaveBeenCalledWith('[EMAIL_RECONCILE_REFUND_LEDGER_REVIEW]', '{"count":1}');
        expect(await pendingRemainder()).toEqual([]);
        const refundNotices = send.mock.calls.flat().filter(({ subject }) => subject.includes(reference) && subject.startsWith('Refund'));
        expect(refundNotices.map(({ text }) => text.match(/\$[\d.]+ CAD/)?.[0])).toEqual(['$5.00 CAD']);
        h.hooks = [];
      }
      expect((await call('payments/refund', full)).status).toBe(409);
      const drains = await Promise.all([call('email-outbox/process'), call('email-outbox/process'), call('email-outbox/process')]);
      expect(drains.map((r) => r.status)).toEqual([200, 200, 200]);
      expect((await call('email-outbox/process')).status).toBe(200);
      const rows = await h.q(`select dedupe_key, template_data->>'amount' as amount, status, attempts
        from transactional_email_outbox where payment_reference = $1 and kind = 'refund_confirmation' order by dedupe_key`, [reference]);
      const notices = send.mock.calls.flat().filter((m) => m.subject.includes(reference) && m.subject.startsWith('Refund'));
      expect(rows).toEqual([
        { dedupe_key: reference, amount: '14.99', status: 'sent', attempts: 1 },
        { dedupe_key: `${reference}:p:synthetic-partial-key`, amount: '5', status: 'sent', attempts: 1 },
      ]);
      expect(notices.map((m) => m.text.match(/\$[\d.]+ CAD/)?.[0]).sort()).toEqual(['$14.99 CAD', '$5.00 CAD']);
    } finally {
      h.hooks = [];
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  }, 30_000);
});
