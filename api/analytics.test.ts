import { describe, expect, it, vi } from 'vitest';
import { validateEvent } from '../shared/analytics/events';
import { deriveRevenue } from '../shared/analytics/revenue';
import { buildSummary, summaryToCsv, type StoredEvent } from '../shared/analytics/report';
import { handleEvent, type InsertRow } from '../functions/api/analytics/event';
import { handleSummary } from '../functions/api/analytics/summary';

const ON = { ANALYTICS_ENABLED: 'true' };
const ADMIN_ENV = { ADMIN_EMAILS: 'owner@example.test', ADMIN_UIDS: '' };
const NOW = new Date('2026-12-03T12:00:00Z');

function post(body: unknown, headers: Record<string, string> = {}, method = 'POST'): Request {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return new Request('https://example.test/api/analytics/event', { method, body: method === 'GET' ? undefined : text, headers: { 'content-type': 'application/json', ...headers } });
}

const OK_EVENT = { event: 'page_view', page: 'landing', device: 'mobile', source: 'youtube', medium: 'video', campaign: 'launch_2026', content: 'hook-a' };

describe('validateEvent', () => {
  it('accepts a minimal allowlisted event and takes country from the edge header only', () => {
    const r = validateEvent({ event: 'page_view' }, 'CA');
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.event.event).toBe('page_view');
      expect(r.event.country).toBe('CA');
      expect(r.event.page).toBe('other_public');
      expect(r.event.device).toBe('unknown');
    }
  });

  it('rejects any field outside the allowlist, such as identifiers, paths or IP addresses', () => {
    for (const key of ['userId', 'email', 'ip', 'path', 'url', 'caseId', 'referrer']) {
      expect(validateEvent({ event: 'page_view', [key]: 'x' }, 'CA')).toEqual({ ok: false, reason: 'unknown_field' });
    }
  });

  it('rejects unknown events and non-object bodies', () => {
    expect(validateEvent({ event: 'purchase_completed' }, 'CA').ok).toBe(false);
    expect(validateEvent(null, 'CA').ok).toBe(false);
    expect(validateEvent(['page_view'], 'CA').ok).toBe(false);
  });

  it('maps an unknown page to other_public and an unknown device to unknown', () => {
    const r = validateEvent({ event: 'page_view', page: '/case/123', device: 'watch' }, null);
    expect(r.ok && r.event.page).toBe('other_public');
    expect(r.ok && r.event.device).toBe('unknown');
  });

  it('drops a malformed country code rather than storing it', () => {
    const r = validateEvent({ event: 'page_view' }, 'canada');
    expect(r.ok && r.event.country).toBeNull();
  });

  it('keeps valid campaign tags and reports rejected ones', () => {
    const good = validateEvent(OK_EVENT, 'CA');
    expect(good.ok && good.event.campaign).toEqual({ source: 'youtube', medium: 'video', campaign: 'launch_2026', content: 'hook-a', term: null });
    expect(good.ok && good.rejectedCampaignFields).toEqual([]);

    const bad = validateEvent({ event: 'page_view', source: 'myspace', medium: 'Bad Medium!', campaign: 'x y' }, 'CA');
    expect(bad.ok).toBe(true);
    if (bad.ok) {
      expect(bad.event.campaign.source).toBeNull();
      expect(bad.event.campaign.medium).toBeNull();
      expect(bad.event.campaign.campaign).toBeNull();
      expect(bad.rejectedCampaignFields.sort()).toEqual(['campaign', 'medium', 'source']);
    }
  });
});

describe('ingest handler', () => {
  it('does nothing and answers 204 when the flag is off (default)', async () => {
    const insert = vi.fn(async () => undefined);
    const res = await handleEvent(post({ event: 'page_view' }, { 'cf-ipcountry': 'CA' }), {}, { insert });
    expect(res.status).toBe(204);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(insert).not.toHaveBeenCalled();
  });

  it('stores only the sanitized allowlisted columns when enabled', async () => {
    const rows: InsertRow[] = [];
    const res = await handleEvent(post(OK_EVENT, { 'cf-ipcountry': 'CA' }), ON, { insert: async (r) => { rows.push(r); } });
    expect(res.status).toBe(204);
    expect(rows).toHaveLength(1);
    expect(Object.keys(rows[0]).sort()).toEqual(
      ['campaign_campaign', 'campaign_content', 'campaign_medium', 'campaign_source', 'campaign_term', 'country', 'device', 'event', 'page'].sort(),
    );
    expect(rows[0]).toMatchObject({ event: 'page_view', page: 'landing', device: 'mobile', country: 'CA', campaign_source: 'youtube' });
  });

  it('drops events with unknown fields without inserting, and still answers 204', async () => {
    const insert = vi.fn(async () => undefined);
    const res = await handleEvent(post({ event: 'page_view', userId: 'abc' }, {}), ON, { insert });
    expect(res.status).toBe(204);
    expect(insert).not.toHaveBeenCalled();
  });

  it('ignores oversized bodies, malformed JSON and non-POST requests, always with 204', async () => {
    const insert = vi.fn(async () => undefined);
    expect((await handleEvent(post('{'), ON, { insert })).status).toBe(204);
    expect((await handleEvent(post({ event: 'page_view', content: 'x'.repeat(5000) }), ON, { insert })).status).toBe(204);
    expect((await handleEvent(post({ event: 'page_view' }, {}, 'GET'), ON, { insert })).status).toBe(204);
    expect(insert).not.toHaveBeenCalled();
  });

  it('isolates storage failures: the customer always receives 204', async () => {
    const res = await handleEvent(post({ event: 'page_view' }, { 'cf-ipcountry': 'CA' }), ON, {
      insert: async () => { throw new Error('database down'); },
    });
    expect(res.status).toBe(204);
  });
});

describe('owner summary handler', () => {
  const adminVerify = async () => ({ status: 'verified', uid: 'uid-owner', email: 'owner@example.test', emailVerified: true }) as never;
  const nonAdminVerify = async () => ({ status: 'verified', uid: 'uid-user', email: 'someone@example.test', emailVerified: true }) as never;
  const unverified = async () => ({ status: 'unverified' }) as never;

  const events: StoredEvent[] = [
    { occurred_at: '2026-11-20T10:00:00Z', event: 'page_view', page: 'home', device: 'mobile', country: 'CA', campaign_source: 'youtube', campaign_medium: 'video', campaign_campaign: 'launch', campaign_content: null, campaign_term: null },
    { occurred_at: '2026-11-20T11:00:00Z', event: 'checkout_initiated', page: 'pricing', device: 'desktop', country: 'CA', campaign_source: null, campaign_medium: null, campaign_campaign: null, campaign_content: null, campaign_term: null },
  ];
  const payments = [
    { reference_number: 'PS-AAAAA', amount: 49.99, plan: 'basic', status: 'approved', submitted_at: '2026-11-20T09:00:00Z', approved_at: '2026-11-20T09:30:00Z' },
    { reference_number: 'PS-AAAAA', amount: 49.99, plan: 'basic', status: 'approved', submitted_at: '2026-11-20T09:00:00Z', approved_at: '2026-11-20T09:30:00Z' },
    { reference_number: 'PS-BBBBB', amount: 9.99, plan: 'basic', status: 'pending', submitted_at: '2026-12-03T11:00:00Z', approved_at: null },
    { reference_number: 'PS-CCCCC', amount: 9.99, plan: 'basic', status: 'pending', submitted_at: '2026-11-01T11:00:00Z', approved_at: null },
  ];
  const fakeRest = async (path: string) => (path.startsWith('analytics_events') ? events : payments) as never;
  const url = (q: string) => new Request(`https://example.test/api/analytics/summary?${q}`);

  it('refuses unverified callers with 401 and signed-in non-administrators with 403', async () => {
    const a = await handleSummary(url('from=2026-11-01&to=2026-11-30'), ADMIN_ENV, { verify: unverified, rest: fakeRest as never });
    expect(a.status).toBe(401);
    const b = await handleSummary(url('from=2026-11-01&to=2026-11-30'), ADMIN_ENV, { verify: nonAdminVerify, rest: fakeRest as never });
    expect(b.status).toBe(403);
  });

  it('validates the range, period and format', async () => {
    const deps = { verify: adminVerify, rest: fakeRest as never, now: () => NOW };
    expect((await handleSummary(url('from=2026-12-05&to=2026-12-01'), ADMIN_ENV, deps)).status).toBe(400);
    expect((await handleSummary(url('from=2026-1-1&to=2026-12-01'), ADMIN_ENV, deps)).status).toBe(400);
    expect((await handleSummary(url('from=2025-01-01&to=2026-12-01'), ADMIN_ENV, deps)).status).toBe(400);
    expect((await handleSummary(url('from=2026-11-01&to=2026-11-30&period=year'), ADMIN_ENV, deps)).status).toBe(400);
    expect((await handleSummary(url('from=2026-11-01&to=2026-11-30&format=xlsx'), ADMIN_ENV, deps)).status).toBe(400);
  });

  it('returns JSON with revenue deduped, refunds unavailable, and attribution not claimed', async () => {
    const res = await handleSummary(url('from=2026-11-01&to=2026-12-03&period=month'), ADMIN_ENV, { verify: adminVerify, rest: fakeRest as never, now: () => NOW });
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('application/json');
    const body = await res.json() as { revenue: { grossConfirmed: number; refunds: unknown; pendingWithinWindow: number; abandonedCheckouts: number; attributedRevenue: unknown } };
    expect(body.revenue.grossConfirmed).toBe(49.99);
    expect(body.revenue.refunds).toBeNull();
    expect(body.revenue.attributedRevenue).toBeNull();
    expect(body.revenue.pendingWithinWindow).toBe(1);
    expect(body.revenue.abandonedCheckouts).toBe(1);
  });

  it('returns CSV with aggregate rows only and an attachment filename', async () => {
    const res = await handleSummary(url('from=2026-11-01&to=2026-12-03&format=csv'), ADMIN_ENV, { verify: adminVerify, rest: fakeRest as never, now: () => NOW });
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Disposition')).toContain('attachment');
    const csv = await res.text();
    expect(csv.startsWith('section,key,value\n')).toBe(true);
    expect(csv).toContain('revenue,refunds,unavailable');
    expect(csv).not.toMatch(/PS-[A-Z0-9]{5}/);
    expect(csv).not.toContain('owner@example.test');
  });

  it('reports unavailable data as a status, not as zero, when a store cannot be read', async () => {
    const failing = async (path: string) => { if (path.startsWith('analytics_events')) throw new Error('down'); return payments as never; };
    const res = await handleSummary(url('from=2026-11-01&to=2026-12-03'), ADMIN_ENV, { verify: adminVerify, rest: failing as never, now: () => NOW });
    expect(res.status).toBe(200);
    const body = await res.json() as { totals: Record<string, unknown>; revenue: { grossConfirmed: number } };
    expect(JSON.stringify(body.totals)).toContain('null');
    expect(body.revenue.grossConfirmed).toBe(49.99);
  });
});

describe('revenue derivation', () => {
  it('counts each reference number once and separates pending from abandoned at 24 hours', () => {
    const r = deriveRevenue({
      now: NOW,
      refundedReferences: new Set(),
      rows: [
        { reference_number: 'PS-11111', amount: 10, plan: 'p', status: 'activated', submitted_at: '2026-12-01T00:00:00Z' },
        { reference_number: 'PS-11111', amount: 10, plan: 'p', status: 'activated', submitted_at: '2026-12-01T00:00:00Z' },
        { reference_number: 'PS-22222', amount: 5, plan: 'p', status: 'pending', submitted_at: '2026-12-03T06:00:00Z' },
        { reference_number: 'PS-33333', amount: 5, plan: 'p', status: 'pending', submitted_at: '2026-12-02T00:00:00Z' },
      ],
    });
    expect(r.confirmedCount).toBe(1);
    expect(r.grossConfirmed).toBe(10);
    expect(r.pendingWithinWindow).toBe(1);
    expect(r.abandonedCheckouts).toBe(1);
  });

  it('reports refunds as unavailable (null, not zero) when refund data is not read', () => {
    const r = deriveRevenue({ now: NOW, refundedReferences: null, rows: [{ reference_number: 'PS-44444', amount: 20, plan: 'p', status: 'approved', submitted_at: null }] });
    expect(r.refunds).toBeNull();
    expect(r.netCollected).toBeNull();
    expect(r.refundsReason).toBeTruthy();
  });
});

describe('summary report', () => {
  it('uses null with a reason, never zero, when a denominator is empty', () => {
    const s = buildSummary({ from: '2026-11-01', to: '2026-11-30', period: 'day', generatedAt: NOW, events: [], revenue: null });
    const ratios = Object.values(s.conversion) as { value: number | null; reason: string | null }[];
    expect(ratios.length).toBeGreaterThan(0);
    for (const v of ratios) {
      expect(v.value).toBeNull();
      expect(v.reason).toBeTruthy();
    }
  });

  it('CSV-escapes values that contain commas or quotes', () => {
    const s = buildSummary({ from: '2026-11-01', to: '2026-11-30', period: 'day', generatedAt: NOW, events: [], revenue: null });
    const csv = summaryToCsv({ ...s, limitations: ['a, "quoted" note'] });
    expect(csv).toContain('"a, ""quoted"" note"');
  });
});
