// Partial refunds (owner decision, PR #184 comment 7228793215; pending Migration H) through the real handlers
// (admin approve / refund / refund-preview / revenue, activate-code) against a disposable PostgreSQL behind the real
// PostgREST binary, with P, G, D, the paid credit reservation functions, E, the transactional email outbox and H.
// Only Firebase verification is stubbed; audit history uses the harness's in-memory Storage double. Synthetic
// accounts only; nothing hosted is touched. Skips unless CREDIT_PG_URL is set and a PostgREST binary exists.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as authCheck from '../../functions/api/_auth-check';
import { onRequestPost as activateHandler } from '../../functions/api/activate-code';
import { handleAdminRequest } from '../../functions/api/admin/[[path]]';
import { parseAuditObjectName } from '../../functions/api/_admin-store';
import { Harness, findPostgrest, localJwt } from './helpers/postgrest-harness';

const url = process.env.CREDIT_PG_URL;
const bin = findPostgrest();
const here = path.dirname(fileURLToPath(import.meta.url));
const read = (p: string) => readFileSync(path.resolve(here, p), 'utf8');
const LIVE = read('fixtures/live-nxfh-payment-schema.sql');
const P = read('../../supabase/migrations/20261110004740_preserve_monthly_renewal.sql');
const pending = (f: string) => read(`../../supabase/migrations_pending_approval/${f}`);
const FREE_USAGE = `create table public.free_usage (uid text primary key, email text, analyses_used integer not null default 0,
  first_analysis_at timestamptz, last_analysis_at timestamptz);
grant select, insert, update, delete on public.free_usage to service_role;`;
const PRICES: Record<string, number> = { Basic: 19.99, Premium: 49.99, Pro: 149 };
const DAY = 86400000;
const env = { FIREBASE_PROJECT_ID: 'p', SESSION_SECRET: 'partial-refund-secret', STAGING_SUPABASE_URL: 'https://db.test',
  STAGING_SUPABASE_SERVICE_ROLE_KEY: localJwt('service_role'), PAYMENT_EMAIL: 'pay@example.test',
  TRANSACTIONAL_EMAIL_ENABLED: 'true', TRANSACTIONAL_EMAIL_ALLOWLIST: '@example.test' };
type Json = Record<string, any>;
const enabled = !!url && !!bin;
const tag = `${process.pid}_${Date.now()}`;
let keyN = 0;
const key = () => `k-${Date.now().toString(36)}-${++keyN}`;

function setup(h: () => Harness) {
  let n = 0; let uid = ''; let email = '';
  const customer = () => { n++; uid = `uid-pr-${n}-${Date.now().toString(36)}`; email = `pr${n}.${Date.now().toString(36)}@example.test`; };
  const newRef = () => `PS-R${(Date.now().toString(36) + (++n).toString(36)).toUpperCase().slice(-8)}`;
  const out = async (r: Response) => ({ status: r.status, body: await r.json().catch(() => null) as Json });
  const admin = async (route: string, body?: Json) => out(await handleAdminRequest(
    new Request(`https://cyfsanavigator.com/api/admin/${route}`, body === undefined ? { method: 'GET' }
      : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    env as never, { requireAdmin: (async () => ({ admin: { email: 'ops@example.test', uid: 'admin-1' } })) as never, fetcher: h().fetch as never }));
  /** A paid, approved and (unless activate=false) activated order; returns its reference and session id. */
  const bought = async (plan = 'Premium', activate = true) => {
    const ref = newRef();
    await h().q(`insert into public.payments (plan, amount, reference_number, status, notes, firebase_uid, user_role) values ($1,$2,$3,'pending',$4,$5,'parent')`,
      [plan, PRICES[plan], ref, `email:${email};uid:${uid}`, uid]);
    const ap = await admin('payments/approve', { referenceNumber: ref, amountReceived: PRICES[plan] });
    expect(ap.status).toBe(200);
    if (!activate) return { ref, session: '' };
    const act = await out(await activateHandler({ request: new Request('https://x/api/activate-code', { method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': `10.8.${n % 250}.${n % 200}` }, body: JSON.stringify({ code: ap.body.accessCode, email }) }), env } as never));
    expect(act.status).toBe(200);
    const s = await h().q<{ id: string }>('select coalesce(redeemed_session_id, (select id from public.navigator_paid_sessions where access_code_id = c.id)) as id from public.access_codes c where reference_number = $1 and used_at is not null', [ref]);
    return { ref, session: s[0].id };
  };
  const partial = (ref: string, amount: unknown, idempotencyKey = key()) =>
    admin('payments/refund', { referenceNumber: ref, amount, idempotencyKey, reason: 'goodwill partial refund' });
  const full = (ref: string) => admin('payments/refund', { referenceNumber: ref, reason: 'customer requested a refund' });
  const use = (session: string, used: number) => h().q(
    `insert into public.free_usage (uid, email, analyses_used) values ($1, 'paid', $2) on conflict (uid) do update set analyses_used = excluded.analyses_used`,
    [`paid_session_${session}_total`, used]);
  /** In-progress analyses, as paid_reserve_credit records them: a reserved marker each, counted in the session counter. */
  const reserve = async (session: string, count: number) => {
    await h().q(`insert into public.free_usage (uid, email, analyses_used, last_analysis_at) select 'paid_res_' || $1 || '_r' || g, 'reservation:reserved', g, now() from generate_series(1, $2) g`, [session, count]);
    await h().q(`insert into public.free_usage (uid, email, analyses_used) values ($1, null, $2) on conflict (uid) do update set analyses_used = free_usage.analyses_used + $2`, [`paid_session_${session}_total`, count]);
  };
  /** Analyses the customer can still start: reservations granted by the real paid_reserve_credit (then released). */
  const startable = async (session: string, tierDefault: number) => {
    const c = await h().pool.connect();
    try {
      await c.query('begin');
      let ok = 0;
      for (let i = 0; i < 20; i++) {
        const r = await c.query(`select public.paid_reserve_credit($1, $2, 'total', $3, now(), interval '10 minutes', interval '1 minute') as r`, [session, `probe-${i}`, tierDefault]);
        if (r.rows[0].r.status !== 'reserved') break;
        ok++;
      }
      return ok;
    } finally { await c.query('rollback'); c.release(); }
  };
  const sessionRow = async (id: string) => (await h().q<{ granted_credits: number | null; expires_at: Date; revoked_at: Date | null }>(
    'select granted_credits, expires_at, revoked_at from public.navigator_paid_sessions where id = $1', [id]))[0];
  const ledger = (ref: string) => h().q<{ amount_cents: number; is_full: boolean; actor: string; reason: string; cumulative_cents: number; analyses_removed: number }>(
    'select amount_cents, is_full, actor, reason, cumulative_cents, analyses_removed from public.navigator_payment_refunds where reference_number = $1 order by recorded_at, cumulative_cents', [ref]);
  const outbox = (ref: string) => h().q<{ dedupe_key: string; template_data: Json }>(
    "select dedupe_key, template_data from public.transactional_email_outbox where payment_reference = $1 and kind = 'refund_confirmation' order by created_at", [ref]);
  const audits = (ref: string, action: string) => [...h().audit.entries()]
    .filter(([name]) => { const p = parseAuditObjectName(name); return p?.target === ref && p.action === action; }).map(([, v]) => v as Json);
  beforeEach(() => {
    customer();
    vi.stubGlobal('fetch', h().fetch);
    vi.spyOn(authCheck, 'verifyFirebaseRequest').mockImplementation(async () => ({ status: 'verified', uid, email, emailVerified: true }) as never);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => { h().hooks = []; vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  return { admin, bought, partial, full, use, reserve, startable, sessionRow, ledger, outbox, audits, customer };
}

async function base(h: Harness) {
  await h.start([LIVE, pending('payments_service_role_review_update.sql')]);
  await h.migrate(P, 'access_codes?select=redeemed_session_id&limit=1');
  await h.migrate(pending('access_codes_one_redemption_per_reference.sql'), 'access_codes?select=id&limit=1');
  await h.migrate(FREE_USAGE, 'free_usage?select=uid&limit=1');
  await h.migrate(pending('paid_credit_reservation_functions.sql'), 'free_usage?select=uid&limit=1');
  await h.migrate(pending('paid_sessions_early_renewal_keeps_credits.sql'), 'navigator_paid_sessions?select=granted_credits&limit=1');
  await h.migrate(pending('create_transactional_email_outbox.sql'), 'transactional_email_outbox?select=id&limit=1');
}

describe.skipIf(!enabled)('before Migration H: a partial refund changes nothing', () => {
  const h = new Harness(url ?? '', `partial_pre_${tag}`, bin ?? '');
  beforeAll(async () => { await base(h); });
  afterAll(async () => { await h.stop(); });
  const t = setup(() => h);

  it('is refused with 501 and the order, access and records stay exactly as they were; a full refund still works', async () => {
    const { ref, session } = await t.bought();
    const r = await t.partial(ref, '20.00');
    expect(r.status).toBe(501);
    expect(r.body.code).toBe('PARTIAL_REFUNDS_UNAVAILABLE');
    expect((await t.sessionRow(session)).revoked_at).toBeNull();
    expect(t.audits(ref, 'refund')).toHaveLength(0);
    expect(await t.outbox(ref)).toHaveLength(0);
    const f = await t.full(ref);
    expect(f.status).toBe(200);
    expect(f.body).toMatchObject({ amount: 49.99, amountCents: 4999, ledgerRecorded: false, sessionsRevoked: 1 });
    expect((await t.outbox(ref))[0].template_data).toMatchObject({ amount: 49.99 });
  });
});

describe.skipIf(!enabled)('Migration H: partial refunds through the real admin route', () => {
  const h = new Harness(url ?? '', `partial_h_${tag}`, bin ?? '');
  beforeAll(async () => {
    await base(h);
    await h.migrate(pending('payment_partial_refunds.sql'),
      'rpc/paid_record_refund?p_reference=PS-PROBE&p_amount_cents=1&p_refund_key=&p_actor=&p_reason=&p_full=false&p_dry_run=true');
  });
  afterAll(async () => { await h.stop(); });
  const t = setup(() => h);

  it('records the actual amount in cents with actor and reason, removes unused analyses in proportion and keeps access', async () => {
    const { ref, session } = await t.bought();
    await t.use(session, 2);
    const preview = await t.admin('payments/refund-preview', { referenceNumber: ref, amount: '20.00' });
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({ amount: 20, paidAmount: 49.99, priorRefunds: 0, remainingRefundable: 29.99,
      analyses: { purchased: 5, consumed: 2, reserved: 0, unused: 3 }, analysesRemoved: 2, warnings: [] });
    expect(await t.ledger(ref)).toHaveLength(0); // the preview writes nothing

    const r = await t.partial(ref, '20.00');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ partial: true, amount: 20, amountCents: 2000, paidAmount: 49.99, priorRefunds: 0, refundedTotal: 20,
      remainingRefundable: 29.99, analyses: { purchased: 5, consumed: 2, reserved: 0, unused: 3 }, analysesRemoved: 2,
      analysesNotRemovable: 0, daysRemoved: 0, resumed: false, auditRecorded: true, refundEmailQueued: true });
    // floor(5 x 2000 / 4999) = 2 of the 3 unused analyses go; used ones stay used; access continues.
    const s = await t.sessionRow(session);
    expect(s).toMatchObject({ granted_credits: 3, revoked_at: null });
    expect(await t.startable(session, 5)).toBe(1);
    expect(await t.ledger(ref)).toEqual([{ amount_cents: 2000, is_full: false, actor: 'ops@example.test', reason: 'goodwill partial refund', cumulative_cents: 2000, analyses_removed: 2 }]);
    expect(t.audits(ref, 'refund')).toHaveLength(0); // not a full refund: the order is not "refunded"
    expect(t.audits(ref, 'refund-partial')[0]).toMatchObject({ admin: 'ops@example.test', reason: 'goodwill partial refund', details: { amountCents: 2000 } });
    const mail = await t.outbox(ref);
    expect(mail).toHaveLength(1);
    expect(mail[0].template_data).toMatchObject({ amount: 20, partial: true });

    const rev = await t.admin('revenue');
    expect(rev.status).toBe(200);
    const row = (await h.q<{ approved: string }>("select coalesce(sum(amount), 0)::text as approved from public.payments where status = 'approved'"))[0];
    const partials = (await h.q<{ c: string }>('select coalesce(sum(amount_cents), 0)::text as c from public.navigator_payment_refunds where not is_full'))[0];
    expect(rev.body.totals.refundedAmount).toBe(Number(partials.c) / 100);
    expect(rev.body.totals.netAmount).toBe(Math.round((Number(row.approved) * 100 - Number(partials.c))) / 100);
  });

  it('a repeated request with the same key changes nothing and queues no second email', async () => {
    const { ref, session } = await t.bought();
    const k = key();
    const a = await t.partial(ref, '10.00', k);
    const b = await t.partial(ref, '10.00', k);
    expect(a.status).toBe(200); expect(b.status).toBe(200);
    expect(b.body).toMatchObject({ resumed: true, amountCents: 1000, analysesRemoved: 1 });
    expect(await t.ledger(ref)).toHaveLength(1);
    expect((await t.sessionRow(session)).granted_credits).toBe(4);
    expect(await t.outbox(ref)).toHaveLength(1);
    expect(t.audits(ref, 'refund-partial')).toHaveLength(1);
  });

  it('cumulative refunds never exceed the amount paid; the whole remainder needs an explicit full refund, which returns only what is left', async () => {
    const { ref, session } = await t.bought();
    expect((await t.partial(ref, '50.00')).body.code).toBe('REFUND_EXCEEDS_REMAINING');
    expect((await t.partial(ref, '49.99')).body.code).toBe('USE_FULL_REFUND');
    expect((await t.partial(ref, '0')).body.code).toBe('INVALID_AMOUNT');
    expect((await t.partial(ref, '-5')).body.code).toBe('INVALID_AMOUNT');
    expect((await t.partial(ref, '1.005')).body.code).toBe('INVALID_AMOUNT');
    expect((await t.partial(ref, '20')).status).toBe(200);           // 2 analyses removed (floor 5 x 2000/4999)
    const second = await t.partial(ref, '20.00');                     // cumulative 40.00: floor(5 x 4000/4999) = 4
    expect(second.body).toMatchObject({ priorRefunds: 20, refundedTotal: 40, remainingRefundable: 9.99, analysesRemoved: 2 });
    expect((await t.sessionRow(session)).granted_credits).toBe(1);
    expect((await t.partial(ref, '10.00')).body.code).toBe('REFUND_EXCEEDS_REMAINING');
    const f = await t.full(ref);
    expect(f.status).toBe(200);
    expect(f.body).toMatchObject({ amount: 9.99, amountCents: 999, paidAmount: 49.99, ledgerRecorded: true, sessionsRevoked: 1 });
    expect((await t.ledger(ref)).reduce((s, r) => s + r.amount_cents, 0)).toBe(4999);
    expect((await t.outbox(ref)).map((m) => m.template_data.amount)).toEqual([20, 20, 9.99]);
    expect(t.audits(ref, 'refund')[0].details).toMatchObject({ amount: 9.99, amountCents: 999 });
    expect((await t.partial(ref, '1.00')).body.code).toBe('ALREADY_REFUNDED');
    expect((await t.full(ref)).body.code).toBe('ALREADY_REFUNDED');
  });

  it('a fully consumed pack: the refund is recorded, nothing used is taken back, and every warning is shown', async () => {
    const { ref, session } = await t.bought();
    await t.use(session, 5);
    const r = await t.partial(ref, '10.00');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ analyses: { purchased: 5, consumed: 5, reserved: 0, unused: 0 }, analysesRemoved: 0, analysesNotRemovable: 1 });
    expect(r.body.warnings.join(' ')).toMatch(/already been used/);
    expect(r.body.warnings.join(' ')).toMatch(/never goes below zero/);
    expect(r.body.warnings.join(' ')).toMatch(/larger than the value/);
    expect(await t.sessionRow(session)).toMatchObject({ granted_credits: null, revoked_at: null });
  });

  it('analyses in progress (reserved) are not taken back; only unused ones are', async () => {
    const { ref, session } = await t.bought();
    await t.use(session, 2);
    await t.reserve(session, 2);
    const r = await t.partial(ref, '30.00'); // floor(5 x 3000/4999) = 3, but only 1 is unused
    expect(r.body).toMatchObject({ analyses: { purchased: 5, consumed: 2, reserved: 2, unused: 1 }, analysesRemoved: 1, analysesNotRemovable: 2 });
    expect((await t.sessionRow(session)).granted_credits).toBe(4);
    expect(await h.q("select 1 from public.free_usage where uid like 'paid_res_' || $1 || '_r%' and email = 'reservation:reserved'", [session])).toHaveLength(2);
    expect(await t.startable(session, 5)).toBe(0);
  });

  it('two different partial refunds at once cannot together exceed the amount paid; the same key at once applies once', async () => {
    const { ref, session } = await t.bought();
    const both = await Promise.all([t.partial(ref, '30.00'), t.partial(ref, '30.00')]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await t.ledger(ref)).toHaveLength(1);
    const k = key();
    const same = await Promise.all([t.partial(ref, '5.00', k), t.partial(ref, '5.00', k), t.partial(ref, '5.00', k)]);
    expect(same.every((r) => r.status === 200)).toBe(true);
    expect(same.filter((r) => !r.body.resumed)).toHaveLength(1);
    expect((await t.ledger(ref)).map((r) => r.amount_cents)).toEqual([3000, 500]);
    // floor(5 x 3500/4999) = 3 in total, removed once
    expect((await t.sessionRow(session)).granted_credits).toBe(2);
  });

  it('a partial refund racing a full refund still totals exactly the amount paid', async () => {
    const { ref } = await t.bought();
    const [p, f] = await Promise.all([t.partial(ref, '15.00'), t.full(ref)]);
    expect(f.status).toBe(200);
    const total = (await t.ledger(ref)).reduce((s, r) => s + r.amount_cents, 0);
    expect(total).toBe(4999);
    expect(f.body.amountCents).toBe(p.status === 200 ? 3499 : 4999);
  });

  it('an order that is not activated, or not paid, cannot be partly refunded', async () => {
    const { ref } = await t.bought('Premium', false);
    expect((await t.partial(ref, '10.00')).body.code).toBe('ORDER_NOT_ACTIVATED');
    const f = await t.full(ref);
    expect(f.body).toMatchObject({ amountCents: 4999, codesExpired: 1 });
    const pendingRef = 'PS-RPEND' + Date.now().toString(36).toUpperCase().slice(-4);
    await h.q(`insert into public.payments (plan, amount, reference_number, status, notes, firebase_uid, user_role) values ('Premium', 49.99, $1, 'pending', 'email:x@example.test;uid:u', 'u', 'parent')`, [pendingRef]);
    expect((await t.partial(pendingRef, '10.00')).body.code).toBe('PAYMENT_NOT_RECEIVED');
  });

  it('a topped-up account: partial then full refund of the second pack leaves the first pack whole', async () => {
    const a = await t.bought();
    const b = await t.bought();
    expect(b.session).toBe(a.session); // E: the early re-purchase extends the same entitlement
    expect((await t.sessionRow(a.session)).granted_credits).toBe(10);
    const before = (await t.sessionRow(a.session)).expires_at.getTime();
    expect((await t.partial(b.ref, '20.00')).body.analysesRemoved).toBe(2);
    expect((await t.sessionRow(a.session)).granted_credits).toBe(8);
    const f = await t.full(b.ref);
    expect(f.status).toBe(200);
    const s = await t.sessionRow(a.session);
    expect(s).toMatchObject({ granted_credits: 5, revoked_at: null }); // 8 - (5 - 2 already removed)
    expect(Math.round((before - s.expires_at.getTime()) / DAY)).toBe(30);
    expect(f.body.amountCents).toBe(2999);
  });

  it('a partial refund after a pack refund of the same order is refused and takes nothing more (service-RPC boundary)', async () => {
    const a = await t.bought();
    const b = await t.bought();
    expect((await t.sessionRow(a.session)).granted_credits).toBe(10);
    const code = (await h.q<{ id: string }>('select id from public.access_codes where reference_number = $1 and used_at is not null', [b.ref]))[0].id;
    const r = await h.fetch('https://db.test/rest/v1/rpc/paid_refund_one_off_pack', { method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${localJwt('service_role')}` },
      body: JSON.stringify({ p_session: a.session, p_refund_key: `${b.ref}:${code}`, p_days: 30 }) });
    expect((await r.json()).status).toBe('applied');
    expect((await t.sessionRow(a.session)).granted_credits).toBe(5);
    expect(await t.partial(b.ref, '20.00')).toMatchObject({ status: 409, body: { code: 'PACK_ALREADY_REFUNDED' } });
    expect((await t.admin('payments/refund-preview', { referenceNumber: b.ref, amount: '20.00' })).body.code).toBe('PACK_ALREADY_REFUNDED');
    expect((await t.sessionRow(a.session)).granted_credits).toBe(5); // not 3: one pack loses 5, never 7
    expect(await t.ledger(b.ref)).toEqual([]);
    expect((await t.partial(a.ref, '20.00')).body.analysesRemoved).toBe(2); // the other order is its own purchase
  });

  const packRefund = async (session: string, refundKey: string) => (await (await h.fetch('https://db.test/rest/v1/rpc/paid_refund_one_off_pack', {
    method: 'POST', headers: { 'content-type': 'application/json', Authorization: `Bearer ${localJwt('service_role')}` },
    body: JSON.stringify({ p_session: session, p_refund_key: refundKey, p_days: 30 }) })).json()) as Json;
  const usedCode = async (ref: string) => (await h.q<{ id: string }>('select id from public.access_codes where reference_number = $1 and used_at is not null', [ref]))[0].id;

  it.each([
    ['tab and NBSP padding around both parts', (ref: string, code: string) => `\t${ref}\u00a0:\u00a0${code}\t`],
    ['a lowercase, padded reference', (ref: string, code: string) => `  ${ref.toLowerCase()}  :${code}`],
    ['an unrelated prefix', (_ref: string, code: string) => `receipt-7:${code}`],
    ['an unrelated prefix and empty suffix', () => 'receipt-7:'],
    ['the reference alone', (ref: string) => ref],
  ])('a pack refund key with %s is not linked to an order: nothing is taken back and no receipt is written', async (_label, k) => {
    const a = await t.bought();
    const b = await t.bought();
    const refundKey = (k as (r: string, c: string) => string)(b.ref, await usedCode(b.ref));
    expect(await packRefund(a.session, refundKey)).toEqual({ status: 'not_linked' });
    expect((await t.sessionRow(a.session)).granted_credits).toBe(10);
    expect(await h.q('select 1 from public.navigator_paid_session_refunds where session_id = $1', [a.session])).toEqual([]);
    expect((await t.partial(b.ref, '20.00')).body.analysesRemoved).toBe(2); // one deduction in total: 10 -> 8
  });

  it('a service caller cannot write a pack receipt directly, so a forged link cannot block a partial refund', async () => {
    const a = await t.bought();
    const b = await t.bought();
    const code = await usedCode(b.ref);
    const row = { refund_key: `forged-${b.ref}`, session_id: a.session, granted_before: 10, granted_after: 5, used_at_refund: 0,
      reserved_at_refund: 0, used_beyond_remaining: 0, reference_number: b.ref, access_code_id: code };
    const post = await h.fetch('https://db.test/rest/v1/navigator_paid_session_refunds', { method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${localJwt('service_role')}` }, body: JSON.stringify(row) });
    expect(post.status).toBe(403);
    expect((await post.json()).code).toBe('42501');
    const c = await h.pool.connect();
    try {
      await c.query('begin');
      await c.query('set local role service_role');
      await expect(c.query(`insert into public.navigator_paid_session_refunds (refund_key, session_id, granted_before, granted_after, used_at_refund,
        reserved_at_refund, used_beyond_remaining, reference_number, access_code_id) values ($1, $2, 10, 5, 0, 0, 0, $3, $4)`,
        [row.refund_key, a.session, b.ref, code])).rejects.toMatchObject({ code: '42501' });
    } finally { await c.query('rollback'); c.release(); }
    expect(await h.q('select 1 from public.navigator_paid_session_refunds where session_id = $1', [a.session])).toEqual([]);
    expect((await t.partial(b.ref, '20.00')).body.analysesRemoved).toBe(2);
    expect(await packRefund(a.session, `${b.ref}:${code}`)).toMatchObject({ status: 'applied' }); // the RPC still writes it
  });

  it("a code of another session is not linked, and a reference containing ':' only matches its own order", async () => {
    const a = await t.bought();
    const b = await t.bought();
    t.customer();
    const other = await t.bought();
    expect(await packRefund(a.session, `${other.ref}:${await usedCode(other.ref)}`)).toEqual({ status: 'not_linked' });
    // Order X and order X:BRANCH: the receipt for X:BRANCH's code must not block X.
    const branch = `${b.ref}:BRANCH`;
    await h.q('update public.payments set reference_number = $2 where reference_number = $1', [b.ref, branch]);
    await h.q('update public.access_codes set reference_number = $2 where reference_number = $1', [b.ref, branch]);
    expect(await packRefund(a.session, `${branch}:${await usedCode(branch)}`)).toMatchObject({ status: 'applied', granted_after: 5 });
    expect(await h.q('select reference_number from public.navigator_paid_session_refunds where session_id = $1', [a.session])).toEqual([{ reference_number: branch }]);
    expect((await t.partial(a.ref, '20.00')).body.analysesRemoved).toBe(2); // X is not the refunded order
    expect(await h.q<{ s: Json }>("select public.paid_record_refund($1, 2000, $2, 'ops', 'probe') as s", [branch, key()]))
      .toMatchObject([{ s: { status: 'pack_refunded' } }]);
  });

  it('a monthly plan keeps its analyses and loses days in proportion, rounded in the customer\'s favour', async () => {
    const { ref, session } = await t.bought('Pro');
    const before = (await t.sessionRow(session)).expires_at.getTime();
    const r = await t.partial(ref, '74.50'); // floor(30 x 7450/14900) = 15
    expect(r.body).toMatchObject({ analyses: null, daysRemoved: 15, amountCents: 7450 });
    const s = await t.sessionRow(session);
    expect(Math.round((before - s.expires_at.getTime()) / DAY)).toBe(15);
    expect(s.revoked_at).toBeNull();
  });

  it('a monthly renewal partly then fully refunded takes back 30 days in total, never the days another order paid for', async () => {
    const a = await t.bought('Pro');
    const b = await t.bought('Pro');
    expect(b.session).toBe(a.session); // P: the renewal extends the same entitlement
    const before = (await t.sessionRow(a.session)).expires_at.getTime();
    expect((await t.partial(b.ref, '74.50')).body.daysRemoved).toBe(15);
    const f = await t.full(b.ref);
    expect(f.status).toBe(200);
    expect(f.body).toMatchObject({ amountCents: 7450, sessionsShortened: 1, shorteningsForReview: 0 });
    const s = await t.sessionRow(a.session);
    expect(Math.round((before - s.expires_at.getTime()) / DAY)).toBe(30); // 15 + 15, not 15 + 30
    expect(s.revoked_at).toBeNull();
  });

  it('a monthly refund worth more days than remain records only the whole days actually removed', async () => {
    const { ref, session } = await t.bought('Pro');
    await h.q(`update public.navigator_paid_sessions set expires_at = now() + interval '5 days 12 hours' where id = $1`, [session]);
    const before = (await t.sessionRow(session)).expires_at.getTime();
    const r = await t.partial(ref, '74.50'); // worth 15 days; only 5 whole days left
    expect(r.status).toBe(200);
    expect(r.body.daysRemoved).toBe(5);
    expect(r.body.warnings.join(' ')).toMatch(/only 5 whole day/);
    expect((await h.q<{ days_removed: number }>('select days_removed from public.navigator_payment_refunds where reference_number = $1', [ref]))[0].days_removed).toBe(5);
    const s = await t.sessionRow(session);
    expect(Math.round((before - s.expires_at.getTime()) / DAY)).toBe(5);
    expect(s.expires_at.getTime()).toBeGreaterThan(Date.now()); // the part day stays with the customer
  });
});

describe.skipIf(!enabled)('Migration H preflight and rollback', () => {
  const h = new Harness(url ?? '', `partial_rb_${tag}`, bin ?? '');
  const H_PROBE = 'rpc/paid_record_refund?p_reference=PS-PROBE&p_amount_cents=1&p_refund_key=&p_actor=&p_reason=&p_full=false&p_dry_run=true';
  beforeAll(async () => { await base(h); });
  afterAll(async () => { await h.stop(); });
  const t = setup(() => h);
  const preflight = async () => {
    const c = await h.pool.connect();
    try {
      const res = await c.query(pending('payment_partial_refunds.preflight.sql')) as unknown as { rows: { check_name: string; ok: boolean; blocking: boolean }[] }[];
      return res.find((r) => r.rows?.length)!.rows;
    } finally { c.release(); }
  };
  const fingerprints = async () => Object.fromEntries((await h.q<{ proname: string; md5: string }>(
    "select proname, md5(prosrc) from pg_proc where proname in ('paid_reserve_credit','paid_refund_one_off_pack','paid_record_refund')")).map((r) => [r.proname, r.md5]));

  it('preflight passes on E, fails once H is applied; rollback refuses to give back removed analyses unless told to, then restores E exactly', async () => {
    const e = await fingerprints();
    expect((await preflight()).filter((r) => r.blocking && !r.ok)).toEqual([]);
    await h.migrate(pending('payment_partial_refunds.sql'), H_PROBE);
    expect((await preflight()).filter((r) => r.blocking && !r.ok).map((r) => r.check_name)).toEqual([
      'paid_reserve_credit equals Migration E (rollback restores that version)',
      'paid_refund_one_off_pack equals Migration E (rollback restores that version)',
    ]);
    const { ref, session } = await t.bought();
    expect((await t.partial(ref, '20.00')).body).toMatchObject({ analysesRemoved: 2 });
    await expect(h.q(pending('payment_partial_refunds.rollback.sql'))).rejects.toMatchObject({ code: '55000' });
    expect((await fingerprints()).paid_record_refund).toBeDefined();
    const c = await h.pool.connect();
    try {
      await c.query("set navigator.allow_partial_refund_restore = 'on'");
      await c.query(pending('payment_partial_refunds.rollback.sql'));
    } finally { c.release(); }
    expect(await fingerprints()).toEqual(e);
    expect(await h.q("select has_table_privilege('service_role', 'public.navigator_paid_session_refunds', 'select, insert') as ok")).toEqual([{ ok: true }]);
    expect(await t.startable(session, 5)).toBe(5); // E's wrapper: never below the tier default
    expect(await t.ledger(ref)).toHaveLength(1); // the money already returned stays on record
    await h.migrate(pending('payment_partial_refunds.sql'), H_PROBE); // re-applies over the kept table
    expect(await t.startable(session, 5)).toBe(3);
    expect(await h.q("select has_any_column_privilege('service_role', 'public.navigator_paid_session_refunds', 'insert') as ok")).toEqual([{ ok: false }]);
  });

  const verify = async () => {
    const c = await h.pool.connect();
    try {
      const res = await c.query(pending('payment_partial_refunds.verify.sql')) as unknown as { rows: { check_name: string; ok: boolean }[] }[];
      return res.find((r) => r.rows?.length)!.rows;
    } finally { c.release(); }
  };

  it('re-applying E alone after H is caught by the verify; E then H restores H and the next pack refund works', async () => {
    expect((await verify()).filter((r) => !r.ok)).toEqual([]);
    const a = await t.bought();
    const b = await t.bought();
    expect((await t.partial(b.ref, '20.00')).body.analysesRemoved).toBe(2);
    expect((await t.sessionRow(a.session)).granted_credits).toBe(8);
    await h.migrate(pending('paid_sessions_early_renewal_keeps_credits.sql'), 'navigator_paid_sessions?select=granted_credits&limit=1');
    expect((await verify()).filter((r) => !r.ok).map((r) => r.check_name)).toEqual([
      "paid_reserve_credit equals Migration H (E's version here means E was re-applied after H: apply H again)",
      "paid_refund_one_off_pack equals Migration H (E's version here means E was re-applied after H: apply H again)",
      "pack receipts written only by H's paid_refund_one_off_pack (security definer; service_role cannot insert, update or delete them)",
    ]);
    expect((await preflight()).filter((r) => r.blocking && !r.ok)).toEqual([]); // the repair path: apply H again
    const code = (await h.q<{ id: string }>('select id from public.access_codes where reference_number = $1 and used_at is not null', [b.ref]))[0].id;
    const c = await h.pool.connect();
    try { // with E's functions back the pack refund changes nothing (what the Migration Engineer saw)
      await c.query('begin');
      const r = await c.query('select public.paid_refund_one_off_pack($1, $2, 30) as r', [a.session, `${b.ref}:${code}`]);
      expect(r.rows[0].r.status).toBe('no_top_up');
    } finally { await c.query('rollback'); c.release(); }
    await h.migrate(pending('payment_partial_refunds.sql'), H_PROBE);
    expect((await verify()).filter((r) => !r.ok)).toEqual([]);
    expect((await t.full(b.ref)).status).toBe(200);
    expect((await t.sessionRow(a.session)).granted_credits).toBe(5);
  });

  it('receipts written by E before H are linked by H when exact, and an unlinkable one refuses partial refunds (fail closed)', async () => {
    const a = await t.bought(); const b = await t.bought();
    t.customer();
    const c = await t.bought(); const d = await t.bought();
    const code = async (ref: string) => (await h.q<{ id: string }>('select id from public.access_codes where reference_number = $1 and used_at is not null', [ref]))[0].id;
    await h.migrate(pending('paid_sessions_early_renewal_keeps_credits.sql'), 'navigator_paid_sessions?select=granted_credits&limit=1');
    expect((await h.q<{ r: Json }>('select public.paid_refund_one_off_pack($1, $2, 30) as r', [a.session, `${b.ref}:${await code(b.ref)}`]))[0].r.status).toBe('applied');
    expect((await h.q<{ r: Json }>('select public.paid_refund_one_off_pack($1, $2, 30) as r', [c.session, `\t${d.ref}:${await code(d.ref)}`]))[0].r.status).toBe('applied');
    await h.migrate(pending('payment_partial_refunds.sql'), 'rpc/paid_record_refund?p_reference=PS-PROBE&p_amount_cents=1&p_refund_key=&p_actor=&p_reason=&p_full=false&p_dry_run=true');
    expect((await verify()).filter((r) => !r.ok)).toEqual([]);
    expect(await h.q('select reference_number from public.navigator_paid_session_refunds where session_id = $1', [a.session])).toEqual([{ reference_number: b.ref }]);
    expect(await t.partial(b.ref, '20.00')).toMatchObject({ status: 409, body: { code: 'PACK_ALREADY_REFUNDED' } });
    expect(await t.partial(d.ref, '20.00')).toMatchObject({ status: 409, body: { code: 'PACK_REFUND_UNLINKED' } });
    expect(await t.partial(c.ref, '20.00')).toMatchObject({ status: 409, body: { code: 'PACK_REFUND_UNLINKED' } });
    // E's pack refund leaves the Premium tier default (null = 5); the refused partials changed nothing.
    expect(await t.startable(a.session, 5)).toBe(5);
    expect(await t.startable(c.session, 5)).toBe(5);
    expect(await t.ledger(c.ref)).toEqual([]);
  });

  it('a disabled (not dropped) E guard fails the verify and the preflight', async () => {
    const guard = "Migration E old-app guard present and enabled (trigger guard_stacked_paid_session_reduction)";
    await h.q('alter table public.navigator_paid_sessions disable trigger guard_stacked_paid_session_reduction');
    try {
      expect((await verify()).filter((r) => !r.ok).map((r) => r.check_name)).toEqual([guard]);
      expect((await preflight()).filter((r) => r.blocking && !r.ok).map((r) => r.check_name)).toContain(
        "Migration E old-app guard present and enabled (trigger guard_stacked_paid_session_reduction; H passes it like paid_refund_one_off_pack)");
    } finally { await h.q('alter table public.navigator_paid_sessions enable trigger guard_stacked_paid_session_reduction'); }
    expect((await verify()).filter((r) => !r.ok)).toEqual([]);
  });
});
