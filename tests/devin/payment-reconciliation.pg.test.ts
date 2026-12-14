// Offline verification of the payment reconciliation Worker against an isolated Postgres (PGlite).
// Gmail and the alert channel are mocked. The migration under test is the real pending file.
// The ReconciliationDb below runs the same conditional statements as the PostgREST adapter, so
// the claim algebra (duplicate protection, lease takeover, retry after failed alert) is exercised on real SQL.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { describe, expect, it, vi } from 'vitest';
import {
  AMOUNT_PATTERN,
  CLAIM_LEASE_MS,
  PROCESSED_LABEL_NAME,
  REFERENCE_PATTERN,
  SENDER_QUERY,
  STALE_PENDING_HOURS,
  reconcilePayments,
  type AlertPort,
  type GmailPort,
  type ReconcileDeps,
  type ReconciliationDb,
} from '../../workers/payment-reconciliation/core';
import { decodeMessageBody, postgrestClient, postgrestReconciliationDb } from '../../workers/payment-reconciliation/adapters';
import { runReconciliation } from '../../workers/payment-reconciliation';
import { readFileSync as readSource } from 'node:fs';

const MIGRATION = resolve(__dirname, '../../supabase/migrations_pending_approval/create_gmail_processed_messages.sql');
const GMAIL_AGENT = resolve(__dirname, '../../api/services/gmailAgent.ts');

const PAYMENTS_DDL = `
create table public.payments (
  id serial primary key,
  reference_number text unique,
  amount numeric,
  plan text,
  notes text,
  submitted_at timestamptz,
  status text
);`;

async function freshDb(opts: { preGrant?: boolean } = {}) {
  const db = new PGlite();
  await db.exec(`
    do $$ begin
      if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
      if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
      if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin; end if;
    end $$;`);
  await db.exec(PAYMENTS_DDL);
  if (opts.preGrant) {
    // Simulates Supabase default privileges on a table created by someone else.
    await db.exec(`
      create table public.gmail_processed_messages (message_id text primary key);
      create table public.stale_payment_alerts (reference_number text primary key);
      grant select, insert, update, delete on public.gmail_processed_messages to anon, authenticated;
      grant select, insert, update, delete on public.stale_payment_alerts to anon, authenticated;`);
  }
  await db.exec(readFileSync(MIGRATION, 'utf8'));
  return db;
}

/** Same statements as adapters.ts postgrestReconciliationDb, expressed as SQL. */
function pgliteDb(db: PGlite, wrap?: (name: string, fn: () => Promise<any>) => Promise<any>): ReconciliationDb {
  const run = (name: string, fn: () => Promise<any>) => (wrap ? wrap(name, fn) : fn());
  return {
    claimMessage: (messageId, token, nowIso, leaseUntilIso) =>
      run('claimMessage', async () => {
        const ins = await db.query(
          `insert into gmail_processed_messages (message_id, claim_state, claim_token, lease_until)
           values ($1, 'claimed', $2, $3) on conflict (message_id) do nothing returning message_id`,
          [messageId, token, leaseUntilIso]
        );
        if (ins.rows.length > 0) return true;
        const taken = await db.query(
          `update gmail_processed_messages set claim_token = $2, lease_until = $3
           where message_id = $1 and claim_state = 'claimed' and lease_until < $4 returning message_id`,
          [messageId, token, leaseUntilIso, nowIso]
        );
        return taken.rows.length > 0;
      }),
    finishMessage: (messageId, token, row) =>
      run('finishMessage', async () => {
        const r = await db.query(
          `update gmail_processed_messages set claim_state = 'done', claim_token = null, lease_until = null,
             matched_reference = $3, outcome = $4, alerted_at = $5
           where message_id = $1 and claim_token = $2 and claim_state = 'claimed' returning message_id`,
          [messageId, token, row.matched_reference, row.outcome, row.alerted_at]
        );
        return r.rows.length > 0;
      }),
    releaseMessage: (messageId, token) =>
      run('releaseMessage', async () => {
        await db.query(`delete from gmail_processed_messages where message_id = $1 and claim_token = $2 and claim_state = 'claimed'`, [messageId, token]);
      }),
    listStalePendingPayments: (cutoffIso, limit) =>
      run('listStalePendingPayments', async () => {
        const r = await db.query(
          `select reference_number, amount::float8 as amount, plan, notes,
             to_char(submitted_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as submitted_at
           from stale_payments_to_alert($1::timestamptz, $2)`,
          [cutoffIso, limit]
        );
        return r.rows as any;
      }),
    claimStaleAlert: (ref, token, nowIso, leaseUntilIso) =>
      run('claimStaleAlert', async () => {
        const ins = await db.query(
          `insert into stale_payment_alerts (reference_number, claim_state, claim_token, lease_until)
           values ($1, 'claimed', $2, $3) on conflict (reference_number) do nothing returning reference_number`,
          [ref, token, leaseUntilIso]
        );
        if (ins.rows.length > 0) return true;
        const taken = await db.query(
          `update stale_payment_alerts set claim_token = $2, lease_until = $3
           where reference_number = $1 and claim_state = 'claimed' and lease_until < $4 returning reference_number`,
          [ref, token, leaseUntilIso, nowIso]
        );
        return taken.rows.length > 0;
      }),
    finishStaleAlert: (ref, token, nowIso) =>
      run('finishStaleAlert', async () => {
        const r = await db.query(
          `update stale_payment_alerts set claim_state = 'sent', alerted_at = $3, claim_token = null, lease_until = null
           where reference_number = $1 and claim_token = $2 and claim_state = 'claimed' returning reference_number`,
          [ref, token, nowIso]
        );
        return r.rows.length > 0;
      }),
    releaseStaleAlert: (ref, token) =>
      run('releaseStaleAlert', async () => {
        await db.query(`delete from stale_payment_alerts where reference_number = $1 and claim_token = $2 and claim_state = 'claimed'`, [ref, token]);
      }),
  };
}

type Inbox = Record<string, string>;

function fakeGmail(inbox: Inbox, opts: { labelFails?: boolean } = {}) {
  const labels: string[] = [];
  const port: GmailPort = {
    async listMessageIds(_query: string, max: number) {
      return Object.keys(inbox).filter((id) => !labels.includes(id)).slice(0, max);
    },
    async getBodyText(id) {
      return inbox[id];
    },
    async applyProcessedLabel(id) {
      if (opts.labelFails) throw new Error('label failed');
      labels.push(id);
    },
  };
  return { port, labels };
}

function fakeAlert(result: boolean | (() => boolean) = true) {
  const sent: { subject: string; text: string }[] = [];
  const port: AlertPort = {
    async send(subject, text) {
      const ok = typeof result === 'function' ? result() : result;
      if (ok) sent.push({ subject, text });
      return ok;
    },
  };
  return { port, sent };
}

function makeDeps(db: ReconciliationDb, gmail: GmailPort, alert: AlertPort, clock: { t: Date }): ReconcileDeps {
  return { gmail, db, alert, now: () => clock.t, newToken: () => crypto.randomUUID() };
}

const MATCH = 'Interac e-Transfer: Jane sent you $250.00. Message: PS-ABCD1 for Basic plan.';
const NO_REF = 'Interac e-Transfer: someone sent you $80.00.';
const NO_AMOUNT = 'Interac e-Transfer: reference PS-ZZZZ9 with no amount shown.';

describe('payment reconciliation: duplicate protection', () => {
  it('alerts once per matched message and records it processed; payments are never written', async () => {
    const db = await freshDb();
    await db.query(`insert into payments (reference_number, amount, plan, notes, submitted_at, status) values ('PS-ABCD1', 250, 'basic', 'email:a@example.com', now(), 'pending')`);
    const before = (await db.query(`select status, amount::float8 as amount from payments`)).rows;
    const clock = { t: new Date('2026-12-03T12:00:00Z') };
    const { port: gmail, labels } = fakeGmail({ m1: MATCH });
    const { port: alert, sent } = fakeAlert(true);

    const first = await reconcilePayments(makeDeps(pgliteDb(db), gmail, alert, clock));
    expect(first.matchedPendingApproval).toEqual([{ referenceNumber: 'PS-ABCD1', amount: 250, messageId: 'm1' }]);
    expect(sent).toHaveLength(1);
    expect(sent[0].subject).toContain('PS-ABCD1');
    expect(sent[0].text).toContain('NO access was granted');
    expect(labels).toEqual(['m1']);

    const row = (await db.query(`select claim_state, outcome, claim_token from gmail_processed_messages where message_id = 'm1'`)).rows[0] as any;
    expect(row.claim_state).toBe('done');
    expect(row.outcome).toBe('matched_pending_manual_approval');
    expect(row.claim_token).toBeNull();

    const second = await reconcilePayments(makeDeps(pgliteDb(db), gmail, alert, clock));
    // Labelled mail is no longer listed, so nothing is scanned; the database claim still guards a missed label.
    expect(second.scanned).toBe(0);
    expect(second.matchedPendingApproval).toHaveLength(0);
    expect(sent).toHaveLength(1);

    const after = (await db.query(`select status, amount::float8 as amount from payments`)).rows;
    expect(after).toEqual(before);
    await db.close();
  });

  it('two concurrent runs over the same inbox produce exactly one alert per message', async () => {
    const db = await freshDb();
    const clock = { t: new Date('2026-12-03T12:00:00Z') };
    const inbox: Inbox = { m1: MATCH, m2: MATCH.replace('PS-ABCD1', 'PS-EFGH2'), m3: NO_REF };
    const { port: gmail } = fakeGmail(inbox);
    const { port: alert, sent } = fakeAlert(true);

    const [a, b] = await Promise.all([
      reconcilePayments(makeDeps(pgliteDb(db), gmail, alert, clock)),
      reconcilePayments(makeDeps(pgliteDb(db), gmail, alert, clock)),
    ]);
    expect(sent).toHaveLength(3);
    expect(new Set(sent.map((s) => s.subject)).size).toBe(3);
    expect(a.alreadyProcessed + b.alreadyProcessed).toBe(3);
    const done = (await db.query(`select count(*)::int as n from gmail_processed_messages where claim_state = 'done'`)).rows[0] as any;
    expect(done.n).toBe(3);
    await db.close();
  });

  it('a message held by a live lease is skipped, and taken over only after the lease expires', async () => {
    const db = await freshDb();
    const adapter = pgliteDb(db);
    const t0 = new Date('2026-12-03T12:00:00Z');
    expect(await adapter.claimMessage('m9', '11111111-1111-4111-8111-111111111111', t0.toISOString(), new Date(t0.getTime() + CLAIM_LEASE_MS).toISOString())).toBe(true);
    expect(await adapter.claimMessage('m9', '22222222-2222-4222-8222-222222222222', t0.toISOString(), new Date(t0.getTime() + CLAIM_LEASE_MS).toISOString())).toBe(false);
    const later = new Date(t0.getTime() + CLAIM_LEASE_MS + 1000);
    expect(await adapter.claimMessage('m9', '22222222-2222-4222-8222-222222222222', later.toISOString(), new Date(later.getTime() + CLAIM_LEASE_MS).toISOString())).toBe(true);
    // The original holder can no longer finish or release the claim.
    expect(await adapter.finishMessage('m9', '11111111-1111-4111-8111-111111111111', { matched_reference: null, outcome: 'x', alerted_at: null })).toBe(false);
    await db.close();
  });
});

describe('payment reconciliation: retries and interruption', () => {
  it('a failed alert releases the claim, and the next run delivers it: no lost payment', async () => {
    const db = await freshDb();
    const clock = { t: new Date('2026-12-03T12:00:00Z') };
    const { port: gmail } = fakeGmail({ m1: MATCH });
    let ok = false;
    const { port: alert, sent } = fakeAlert(() => ok);

    const run1 = await reconcilePayments(makeDeps(pgliteDb(db), gmail, alert, clock));
    expect(run1.errors[0].error).toContain('will retry');
    const held = (await db.query(`select count(*)::int as n from gmail_processed_messages`)).rows[0] as any;
    expect(held.n).toBe(0);

    ok = true;
    const run2 = await reconcilePayments(makeDeps(pgliteDb(db), gmail, alert, clock));
    expect(run2.matchedPendingApproval).toHaveLength(1);
    expect(sent).toHaveLength(1);
    const row = (await db.query(`select claim_state from gmail_processed_messages where message_id = 'm1'`)).rows[0] as any;
    expect(row.claim_state).toBe('done');
    await db.close();
  });

  it('a crash after alerting but before recording leaves a lease: the next run re-alerts (duplicate, never lost), then records it', async () => {
    const db = await freshDb();
    const clock = { t: new Date('2026-12-03T12:00:00Z') };
    const { port: gmail } = fakeGmail({ m1: MATCH });
    const { port: alert, sent } = fakeAlert(true);
    // Every finish write fails, as if the process died right after the alert was accepted.
    const failingFinish = pgliteDb(db, async (name, fn) => {
      if (name === 'finishMessage') throw new Error('simulated interruption');
      return fn();
    });
    await reconcilePayments(makeDeps(failingFinish, gmail, alert, clock));
    expect(sent.some((s) => s.subject.includes('Payment match found'))).toBe(true);
    const stuck = (await db.query(`select claim_state from gmail_processed_messages where message_id = 'm1'`)).rows[0] as any;
    expect(stuck.claim_state).toBe('claimed');

    // Within the lease, another run must not alert again.
    const within = new Date(clock.t.getTime() + 60_000);
    const during = await reconcilePayments(makeDeps(pgliteDb(db), gmail, alert, { t: within }));
    expect(during.alreadyProcessed).toBe(1);
    const matchAlerts = () => sent.filter((s) => s.subject.includes('Payment match found')).length;
    expect(matchAlerts()).toBe(1);

    // After the lease expires, it is taken over and completed.
    const after = new Date(clock.t.getTime() + CLAIM_LEASE_MS + 60_000);
    await reconcilePayments(makeDeps(pgliteDb(db), gmail, alert, { t: after }));
    expect(matchAlerts()).toBe(2);
    const done = (await db.query(`select claim_state, outcome from gmail_processed_messages where message_id = 'm1'`)).rows[0] as any;
    expect(done.claim_state).toBe('done');
    expect(done.outcome).toBe('matched_pending_manual_approval');
    await db.close();
  });

  it('a failing Gmail label after a recorded match does not re-alert', async () => {
    const db = await freshDb();
    const clock = { t: new Date('2026-12-03T12:00:00Z') };
    const { port: gmail } = fakeGmail({ m1: MATCH }, { labelFails: true });
    const { port: alert, sent } = fakeAlert(true);
    const run1 = await reconcilePayments(makeDeps(pgliteDb(db), gmail, alert, clock));
    expect(run1.labelErrors).toEqual([{ messageId: 'm1', error: 'label failed' }]);
    await reconcilePayments(makeDeps(pgliteDb(db), gmail, alert, clock));
    expect(sent).toHaveLength(1);
    await db.close();
  });
});

describe('payment reconciliation: matching parity and unmatched outcomes', () => {
  it('records unmatched emails as processed and alerts, as the scanner did', async () => {
    const db = await freshDb();
    const clock = { t: new Date('2026-12-03T12:00:00Z') };
    const { port: gmail } = fakeGmail({ a: NO_REF, b: NO_AMOUNT });
    const { port: alert, sent } = fakeAlert(true);
    const result = await reconcilePayments(makeDeps(pgliteDb(db), gmail, alert, clock));
    expect(result.noMatch.map((n) => n.messageId).sort()).toEqual(['a', 'b']);
    const rows = (await db.query(`select message_id, outcome from gmail_processed_messages order by message_id`)).rows as any[];
    expect(rows).toEqual([
      { message_id: 'a', outcome: 'no_reference_found' },
      { message_id: 'b', outcome: 'no_amount_found' },
    ]);
    expect(sent).toHaveLength(2);
    await db.close();
  });

  it('keeps the scanner regex and sender query exactly (gmailAgent.ts is the reference)', () => {
    const source = readSource(GMAIL_AGENT, 'utf8');
    expect(source).toContain(`const SENDER_QUERY = '${SENDER_QUERY}';`);
    // The scanner keeps its 5-character pattern. The Worker also matches 8-character references.
    expect(source).toContain('const REFERENCE_PATTERN = /\\bPS-[A-Z0-9]{5}\\b/;');
    expect(REFERENCE_PATTERN.test('Ref PS-ABCD1 for basic')).toBe(true);
    expect(REFERENCE_PATTERN.test('Ref PS-ABCD2EFG for basic')).toBe(true);
    expect(source).toContain(`const AMOUNT_PATTERN = ${AMOUNT_PATTERN.toString()};`);
    expect(source).toContain(`const PROCESSED_LABEL_NAME = "${PROCESSED_LABEL_NAME}";`);
    expect(source).toContain(`const STALE_PENDING_HOURS = ${STALE_PENDING_HOURS};`);
  });

  it('decodes base64url bodies, including text/html parts, as the scanner does', () => {
    const plain = Buffer.from('Reference PS-ABCD1, amount $5.00', 'utf8').toString('base64url');
    const html = Buffer.from('<p>PS-ZZZZ9</p>', 'utf8').toString('base64url');
    const text = decodeMessageBody({
      mimeType: 'multipart/alternative',
      parts: [
        { mimeType: 'text/plain', body: { data: plain } },
        { mimeType: 'text/html', body: { data: html } },
      ],
    });
    expect(text).toContain('PS-ABCD1');
    expect(text).toContain('PS-ZZZZ9');
  });
});

describe('payment reconciliation: stale pending payments', () => {
  it('alerts once for a payment pending over 48 hours, and not for a fresh one', async () => {
    const db = await freshDb();
    const now = new Date('2026-12-03T12:00:00Z');
    const old = new Date(now.getTime() - (STALE_PENDING_HOURS + 5) * 3600_000).toISOString();
    const fresh = new Date(now.getTime() - 3600_000).toISOString();
    await db.query(`insert into payments (reference_number, amount, plan, notes, submitted_at, status) values
      ('PS-OLD01', 100, 'basic', 'email:p@example.com', $1, 'pending'),
      ('PS-NEW01', 100, 'basic', null, $2, 'pending')`, [old, fresh]);
    const { port: gmail } = fakeGmail({});
    const { port: alert, sent } = fakeAlert(true);
    const r1 = await reconcilePayments(makeDeps(pgliteDb(db), gmail, alert, { t: now }));
    expect(r1.stalePending.map((s) => s.referenceNumber)).toEqual(['PS-OLD01']);
    expect(sent.filter((s) => s.subject.includes('stuck pending'))).toHaveLength(1);
    await reconcilePayments(makeDeps(pgliteDb(db), gmail, alert, { t: now }));
    expect(sent.filter((s) => s.subject.includes('stuck pending'))).toHaveLength(1);
    await db.close();
  });

  it('retries a stale-payment alert that failed to send', async () => {
    const db = await freshDb();
    const now = new Date('2026-12-03T12:00:00Z');
    const old = new Date(now.getTime() - 60 * 3600_000).toISOString();
    await db.query(`insert into payments (reference_number, amount, plan, notes, submitted_at, status) values ('PS-OLD02', 100, 'basic', null, $1, 'pending')`, [old]);
    const { port: gmail } = fakeGmail({});
    let ok = false;
    const { port: alert, sent } = fakeAlert(() => ok);
    await reconcilePayments(makeDeps(pgliteDb(db), gmail, alert, { t: now }));
    expect(sent).toHaveLength(0);
    ok = true;
    await reconcilePayments(makeDeps(pgliteDb(db), gmail, alert, { t: now }));
    expect(sent).toHaveLength(1);
    await db.close();
  });
});

describe('payment reconciliation: access and backward compatibility', () => {
  it('revokes anon and authenticated access even on tables that already had grants, and enables RLS', async () => {
    const db = await freshDb({ preGrant: true });
    const rows = (await db.query(`
      select has_table_privilege('anon', 'public.gmail_processed_messages', 'SELECT') as anon_gmail,
             has_table_privilege('authenticated', 'public.gmail_processed_messages', 'INSERT') as auth_gmail,
             has_table_privilege('anon', 'public.stale_payment_alerts', 'SELECT') as anon_stale,
             has_table_privilege('authenticated', 'public.stale_payment_alerts', 'UPDATE') as auth_stale,
             has_table_privilege('service_role', 'public.gmail_processed_messages', 'SELECT') as service_gmail
    `)).rows[0] as any;
    expect(rows).toEqual({ anon_gmail: false, auth_gmail: false, anon_stale: false, auth_stale: false, service_gmail: true });
    const rls = (await db.query(`select relname, relrowsecurity from pg_class where relname in ('gmail_processed_messages','stale_payment_alerts') order by relname`)).rows as any[];
    expect(rls.every((r) => r.relrowsecurity === true)).toBe(true);
    await db.close();
  });

  it('treats rows written by the existing scanner (legacy insert shapes) as processed and sent', async () => {
    const db = await freshDb();
    await db.query(`insert into gmail_processed_messages (message_id, matched_reference, outcome, alerted_at) values ('legacy1', 'PS-ABCD1', 'matched_pending_manual_approval', now())`);
    await db.query(`insert into stale_payment_alerts (reference_number) values ('PS-LEG01')`);
    const adapter = pgliteDb(db);
    const t = new Date('2026-12-03T12:00:00Z').toISOString();
    const later = new Date(Date.now() + 365 * 24 * 3600_000).toISOString();
    expect(await adapter.claimMessage('legacy1', '44444444-4444-4444-8444-444444444444', t, later)).toBe(false);
    expect(await adapter.claimStaleAlert('PS-LEG01', '44444444-4444-4444-8444-444444444444', t, later)).toBe(false);
    const states = (await db.query(`select claim_state from gmail_processed_messages where message_id = 'legacy1'`)).rows[0] as any;
    expect(states.claim_state).toBe('done');
    await db.close();
  });
});

describe('payment reconciliation Worker entry', () => {
  it('does nothing while PAYMENT_RECONCILIATION_ENABLED is not exactly "true" (production default)', async () => {
    const fetcher = vi.fn();
    const outcome = await runReconciliation({ PAYMENT_RECONCILIATION_ENABLED: 'false' }, fetcher as any);
    expect(outcome).toEqual({ skipped: true });
    expect(fetcher).not.toHaveBeenCalled();
    const truthy = await runReconciliation({ PAYMENT_RECONCILIATION_ENABLED: 'TRUE' }, fetcher as any);
    expect(truthy).toEqual({ skipped: true });
  });

  it('fails closed without any network call when a required secret is missing', async () => {
    const fetcher = vi.fn();
    await expect(
      runReconciliation({ PAYMENT_RECONCILIATION_ENABLED: 'true', SUPABASE_URL: 'https://example.supabase.co' }, fetcher as any)
    ).rejects.toThrow(/SUPABASE_SERVICE_ROLE_KEY/);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('PostgREST adapter: claims use ignore-duplicates inserts and lease-expiry takeovers, never a plain overwrite', async () => {
    const calls: { method: string; url: string; prefer?: string }[] = [];
    const fetcher = vi.fn(async (url: string, init: any) => {
      calls.push({ method: init.method, url: String(url), prefer: init.headers?.Prefer });
      return new Response(init.method === 'POST' ? '[]' : '[{"message_id":"m1"}]', { status: 200 });
    });
    const call = postgrestClient('https://example.supabase.co', 'service-key', fetcher as any);
    const db = postgrestReconciliationDb(call);
    const claimed = await db.claimMessage('m1', '33333333-3333-4333-8333-333333333333', '2026-12-03T12:00:00.000Z', '2026-12-03T12:10:00.000Z');
    expect(claimed).toBe(true);
    expect(calls[0].method).toBe('POST');
    expect(calls[0].url).toContain('gmail_processed_messages?on_conflict=message_id');
    expect(calls[0].prefer).toContain('ignore-duplicates');
    expect(calls[1].method).toBe('PATCH');
    expect(calls[1].url).toContain('claim_state=eq.claimed');
    expect(calls[1].url).toContain('lease_until=lt.');
  });
});

describe('payment reconciliation: subrequest budget and label progression (review fixes)', () => {
  it('labels unmatched mail so a valid transfer behind it is reached on a later run', async () => {
    const db = await freshDb();
    await db.query(`insert into payments (reference_number, amount, plan, notes, submitted_at, status) values ('PS-ABCD1', 250, 'basic', 'email:a@example.com', now(), 'pending')`);
    const inbox: Inbox = { n1: NO_REF, n2: NO_REF, n3: NO_REF, n4: NO_REF, n5: NO_REF, n6: NO_REF, m1: MATCH };
    const { port: gmail, labels } = fakeGmail(inbox);
    const { port: alert } = fakeAlert(true);
    const clock = { t: new Date('2026-12-03T12:00:00Z') };
    const deps = makeDeps(pgliteDb(db), gmail, alert, clock);
    const first = await reconcilePayments(deps);
    expect(first.matchedPendingApproval).toEqual([]);
    expect(labels).toHaveLength(5);
    const second = await reconcilePayments(deps);
    expect(second.matchedPendingApproval.map((m) => m.referenceNumber)).toEqual(['PS-ABCD1']);
    await db.close();
  });

  it('does not re-alert or spend the run on already-alerted stale payments; a new transfer is still matched', async () => {
    const db = await freshDb();
    const old = new Date('2026-12-01T00:00:00Z').toISOString();
    for (let i = 0; i < 25; i++) {
      const ref = `PS-OLD${String(i).padStart(2, '0')}`;
      await db.query(`insert into payments (reference_number, amount, plan, notes, submitted_at, status) values ($1, 100, 'basic', null, $2, 'pending')`, [ref, old]);
      await db.query(`insert into stale_payment_alerts (reference_number, claim_state, alerted_at) values ($1, 'sent', now())`, [ref]);
    }
    await db.query(`insert into payments (reference_number, amount, plan, notes, submitted_at, status) values ('PS-ABCD1', 250, 'basic', 'email:a@example.com', now(), 'pending')`);
    const { port: gmail } = fakeGmail({ m1: MATCH });
    const { port: alert, sent } = fakeAlert(true);
    const clock = { t: new Date('2026-12-03T12:00:00Z') };
    const result = await reconcilePayments(makeDeps(pgliteDb(db), gmail, alert, clock));
    expect(result.matchedPendingApproval.map((m) => m.referenceNumber)).toEqual(['PS-ABCD1']);
    expect(sent.some((s) => /PS-OLD\d\d/.test(s.subject))).toBe(false);
    await db.close();
  });
});
describe('payment reconciliation: stale candidates are chosen in the database', () => {
  it('skips already-alerted payments in the database, so an unalerted overdue payment is still chosen', async () => {
    const db = await freshDb();
    for (let i = 0; i < 25; i++) {
      const ref = `PS-OLD${String(i).padStart(2, '0')}`;
      await db.query(`insert into payments (reference_number, amount, plan, notes, submitted_at, status) values ($1, 100, 'basic', null, '2026-12-01T00:00:00Z', 'pending')`, [ref]);
      await db.query(`insert into stale_payment_alerts (reference_number, claim_state, alerted_at) values ($1, 'sent', now())`, [ref]);
    }
    await db.query(`insert into payments (reference_number, amount, plan, notes, submitted_at, status) values ('PS-LATE01', 100, 'basic', 'email:late@example.com', '2026-12-01T06:00:00Z', 'pending')`);
    const { port: gmail } = fakeGmail({});
    const { port: alert, sent } = fakeAlert(true);
    const clock = { t: new Date('2026-12-03T12:00:00Z') };
    await reconcilePayments(makeDeps(pgliteDb(db), gmail, alert, clock));
    expect(sent.some((s) => s.subject.includes('PS-LATE01'))).toBe(true);
    await db.close();
  });
});
