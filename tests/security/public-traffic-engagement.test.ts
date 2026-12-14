import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { classifyTraffic, sanitizeTrafficSample, trafficAttribution, trafficPage, type TrafficSample } from '../../shared/trafficAnalytics';
import { onRequestPost } from '../../functions/api/traffic-event';
import { verifyTrafficVisit } from '../../functions/api/traffic-verify';
import { trafficAdminGet, trafficAdminPost } from '../../functions/api/admin/traffic-analytics';
import { adminError, type AdminIdentity } from '../../functions/api/_admin-auth';
import { makeModeCookie, makeTrafficProof, verifiedTrafficMode, type TrafficDb, type TrafficEnv, type TrafficStatement } from '../../functions/api/_traffic-runtime';
import { pruneTraffic } from '../../workers/traffic-retention';

const root = 'https://cyfsanavigator.com';
const owner: AdminIdentity = { uid: 'synthetic-owner', email: 'mr.pelkie@gmail.com' };
const tester: AdminIdentity = { uid: 'synthetic-qa', email: 'qa@example.invalid' };
const secret = 'fixture-only-random-key-do-not-use-0000001';
const mk = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const sample = (edits: Partial<TrafficSample> = {}): TrafficSample => ({
  visit: mk(1), view: mk(2), page: '/', source: 'facebook', campaign: 'ontario_parent_30d',
  activeMs: 2000, engaged: true, automated: false, internal: false, ...edits,
});
function request(path: string, body?: unknown, extra: Record<string, string> = {}) {
  return new Request(root + path, body === undefined ? {} : {
    method: 'POST', body: JSON.stringify(body), headers: {
      origin: root, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', 'user-agent': 'Mozilla/5.0', ...extra,
    },
  });
}
const as = (admin: AdminIdentity) => async () => ({ admin });
const denied = async () => ({ response: adminError('AUTH_REQUIRED', 401, 'Sign in.') });

let sqlite: DatabaseSync;
let db: TrafficDb;
let env: TrafficEnv;
beforeEach(() => {
  sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../../d1/traffic/0001_public_traffic_samples.sql', import.meta.url), 'utf8'));
  db = { prepare: (sql) => {
    const bound = (...v: unknown[]): TrafficStatement => ({
      bind: bound, run: async () => {
        const result = sqlite.prepare(sql).run(...v as never[]);
        return { meta: { changes: Number(result.changes) } };
      },
      all: async <T>() => ({ results: sqlite.prepare(sql).all(...v as never[]) as T[] }),
    });
    return bound();
  }};
  env = { TRAFFIC_DB: db, TRAFFIC_ENABLED: 'true', TRAFFIC_SCOPE: 'production', TRAFFIC_HMAC_KEY: secret, TRAFFIC_RETENTION_READY: 'true' };
});
afterEach(() => sqlite.close());
const put = (s: unknown, headers?: Record<string, string>, e = env) =>
  onRequestPost({ request: request('/api/traffic-event', s, headers), env: e });
const rows = () => sqlite.prepare('SELECT * FROM public_traffic_views').all();
const adminReport = () => trafficAdminGet({ request: request('/api/admin/traffic-analytics?days=7'), env }, as(owner)).then(r => r.json());

describe('Optional public engagement', () => {
  it('normalizes only public routes, registered labels and known referral domains', () => {
    expect(trafficPage('/learn/a-public-slug')).toBe('/learn');
    expect(trafficPage('/start')).toBe('/start');
    expect(trafficPage('/start/')).toBe('/start');
    expect(trafficPage('/start/case-specific-segment')).toBeUndefined();
    for (const tag of ['Ontario_Parent_30d', 'ontario-parent-30d']) {
      expect(trafficAttribution('?utm_source=fb&utm_campaign=' + tag, '', 'cyfsanavigator.com'))
        .toEqual({ source: 'facebook', campaign: 'ontario_parent_30d' });
    }
    for (const route of ['/legal-chat', '/case-workspace/child', '/document-analyzer', '/family-court?name=child', '/signup']) {
      expect(trafficPage(route)).toBeUndefined();
    }
    expect(trafficAttribution('?utm_campaign=private-person&utm_source=fb', 'https://facebook.com/post/121?private=1', 'cyfsanavigator.com'))
      .toEqual({ source: 'facebook', campaign: '' });
    expect(trafficAttribution('', 'https://facebook.com.invalid/secret', 'cyfsanavigator.com').source).toBe('other-referral');
    expect(trafficAttribution('', '', 'cyfsanavigator.com').source).toBe('direct-unknown');
    expect(trafficAttribution('?utm_source=qr&utm_campaign=ontario_parent_30d', '', 'cyfsanavigator.com'))
      .toEqual({ source: 'qr', campaign: 'ontario_parent_30d' });
  });

  it('separates positive signals, known automation, suspicious signals and unknown', () => {
    expect(classifyTraffic(sample(), { userAgent: 'Mozilla' })).toBe('likely-visitor');
    expect(classifyTraffic(sample({ engaged: false }), { userAgent: 'Mozilla' })).toBe('unknown');
    expect(classifyTraffic(sample(), { userAgent: 'Mozilla', bot: { verifiedBot: true } })).toBe('verified-bot');
    expect(classifyTraffic(sample(), { userAgent: 'Mozilla', bot: { score: 15 } })).toBe('likely-bot');
    expect(classifyTraffic(sample(), { userAgent: 'Mozilla', bot: { score: 0 } })).toBe('likely-visitor');
    expect(classifyTraffic(sample({ internal: true }), { userAgent: 'Mozilla' })).toBe('internal-unverified');
    expect(classifyTraffic(sample({ automated: true }), { mode: 'product-test' })).toBe('product-test');
    expect(classifyTraffic(sample({ automated: true }), { mode: 'owner' })).toBe('owner');
  });

  it('refuses non-allowlisted inputs, unauthenticated modes and wrong origin, and fails closed without config', async () => {
    expect(sanitizeTrafficSample({ ...sample(), email: 'x@example.invalid' })).toBeNull();
    expect((await put({ ...sample(), page: '/case-workspace' })).status).toBe(400);
    expect((await put({ ...sample(), source: 'https://example.invalid/profile' })).status).toBe(400);
    expect((await put({ ...sample(), class_rank: 6 })).status).toBe(400);
    expect((await put({ ...sample(), activeMs: 9_000_000 })).status).toBe(400);
    expect((await put({ ...sample(), debug: 'x'.repeat(900) })).status).toBe(400);
    expect((await put(sample(), { origin: 'https://untrusted.invalid' })).status).toBe(403);
    expect((await put(sample(), {}, { ...env, TRAFFIC_RETENTION_READY: 'false' })).status).toBe(204);
    const qa = new Request('https://cyfsa-navigator-staging.pages.dev/api/traffic-event', {
      method: 'POST', body: JSON.stringify(sample()), headers: { 'content-type': 'application/json', origin: 'https://cyfsa-navigator-staging.pages.dev' },
    });
    expect((await onRequestPost({ request: qa, env })).status).toBe(204);
    expect(rows()).toHaveLength(0);
  });

  it('deduplicates page writes and applies an exclusion to the entire visit', async () => {
    await put(sample({ engaged: false, activeMs: 0 }));
    await put(sample());
    await put(sample());
    await put(sample({ activeMs: 500, engaged: false }));
    await put(sample({ view: mk(3), page: '/pricing', activeMs: 4000 }));
    expect(rows()).toHaveLength(2);
    let result = await adminReport();
    expect(result.segments['likely-visitor']).toEqual({ visits: 1, views: 2, ms: 6000 });
    expect(result.guests.sources).toEqual([{ label: 'facebook', campaign: 'ontario_parent_30d', visits: 1, views: 2, ms: 6000 }]);
    expect(result.guests.pages).toHaveLength(2);
    expect(JSON.stringify(rows())).not.toContain(mk(1));
    expect(JSON.stringify(result)).not.toContain('visit_key');
    // A late signed tag for an existing visit excludes every view, even older visitor-class samples.
    const cookie = (await makeModeCookie('product-test', secret)).split(';')[0];
    await put(sample({ view: mk(4), activeMs: 100, internal: true }), { cookie });
    result = await adminReport();
    expect(result.segments['likely-visitor'].visits).toBe(0);
    expect(result.segments['product-test']).toEqual({ visits: 1, views: 3, ms: 6100 });
    expect(result.guests.sources).toEqual([]);
    expect(result.guests.pages).toEqual([]);
  });

  it('only promotes tab-bound, fresh proofs from accounts with verified email', async () => {
    const path = '/api/traffic-verify';
    const customer = { status: 'verified' as const, emailVerified: true, uid: 'customer-id-test', email: 'customer@example.invalid' };
    const visit = mk(55);
    const auth = async () => customer;
    expect((await verifyTrafficVisit({ request: request(path, { visit }), env }, async () => ({ status: 'denied' }))).status).toBe(401);
    expect((await verifyTrafficVisit({ request: request(path, { visit }), env }, async () => ({ ...customer, emailVerified: false }))).status).toBe(403);
    expect((await verifyTrafficVisit({ request: request(path, { visit, customer: 'x@example.invalid' }), env }, auth)).status).toBe(400);
    expect((await verifyTrafficVisit({ request: request(path, { visit }, { origin: 'https://unknown.invalid' }), env }, auth)).status).toBe(403);
    const r = await verifyTrafficVisit({ request: request(path, { visit }), env }, auth);
    expect(r.status).toBe(200);
    const p = await r.json();
    expect(Object.keys(p).sort()).toEqual(['expiresAt', 'proof']);
    expect(JSON.stringify(p)).not.toContain('customer');
    await put(sample({ visit, view: mk(44), source: 'facebook' }));
    let summary = await adminReport();
    expect(summary.segments['verified-account'].visits).toBe(0);
    await put(sample({ visit, view: mk(44), engaged: false, verification: p.proof }));
    await put(sample({ visit, view: mk(43), page: '/pricing', verification: p.proof }));
    await put(sample({ visit: mk(56), view: mk(45), verification: p.proof }));
    const expired = await makeTrafficProof(mk(57), 'verified-account', secret, Date.now() - 130_000);
    await put(sample({ visit: mk(57), view: mk(46), verification: expired.proof }));
    summary = await adminReport();
    expect(summary.segments['verified-account']).toEqual({ visits: 1, views: 2, ms: 4000 });
    expect(summary.segments['likely-visitor'].visits).toBe(2);
    expect(summary.verified.sources[0]).toMatchObject({ label: 'facebook', visits: 1, views: 2 });
    expect(summary.verified.pages).toHaveLength(2);
    expect(JSON.stringify(rows())).not.toMatch(/customer|verified-account|example.invalid/);
    const ownerVisit = mk(58);
    const own = await verifyTrafficVisit({ request: request(path, { visit: ownerVisit }), env },
      async () => ({ status: 'verified', ...owner, emailVerified: true }));
    await put(sample({ visit: ownerVisit, view: mk(47), verification: (await own.json()).proof }));
    summary = await adminReport();
    expect(summary.segments.owner.visits).toBe(1);
    expect(summary.segments['verified-account'].visits).toBe(1);
  });

  it('requires admin access and verifies owner and test labels without a uid or email in the cookie', async () => {
    const path = '/api/admin/traffic-analytics';
    expect((await trafficAdminGet({ request: request(path), env }, denied)).status).toBe(401);
    expect((await trafficAdminPost({ request: request(path, { mode: 'owner' }), env }, denied)).status).toBe(401);
    expect((await trafficAdminPost({ request: request(path, { mode: 'owner' }), env }, as(tester))).status).toBe(403);
    const r = await trafficAdminPost({ request: request(path, { mode: 'owner' }), env }, as(owner));
    expect(r.status).toBe(200);
    const tag = r.headers.get('set-cookie')!;
    expect(tag).toMatch(/HttpOnly; SameSite=Strict/);
    expect(tag).not.toContain(owner.email);
    const cookie = tag.split(';')[0];
    expect(await verifiedTrafficMode(request('/api/traffic-event', sample(), { cookie }), secret)).toBe('owner');
    expect(await verifiedTrafficMode(request('/api/traffic-event', sample(), { cookie: cookie.replace('owner.', 'product-test.') }), secret)).toBeUndefined();
    const expired = (await makeModeCookie('owner', secret, Date.now() - 31 * 86_400_000)).split(';')[0];
    expect(await verifiedTrafficMode(request('/api/traffic-event', sample(), { cookie: expired }), secret)).toBeUndefined();
    await put(sample({ internal: true }), { cookie });
    await put(sample({ visit: mk(3), view: mk(4), engaged: false }));
    await put(sample({ visit: mk(5), view: mk(6) }), { 'user-agent': 'Headless Chrome' });
    const result = await adminReport();
    expect(result.segments.owner.visits).toBe(1);
    expect(result.segments.unknown.visits).toBe(1);
    expect(result.segments['likely-bot'].visits).toBe(1);
    expect(result.segments['likely-visitor'].visits).toBe(0);
  });

  it('expires only traffic rows outside retention and treats missing storage as unavailable rather than zero', async () => {
    await put(sample());
    await put(sample({ visit: mk(3), view: mk(4), page: '/pricing' }));
    const now = Date.now();
    sqlite.prepare('UPDATE public_traffic_views SET captured_at = ? WHERE page = ?').run(new Date(now - 36 * 86_400_000).toISOString(), '/');
    await pruneTraffic(db, now);
    expect(rows().map(r => r.page)).toEqual(['/pricing']);
    sqlite.exec('DROP TABLE public_traffic_views');
    expect((await trafficAdminGet({ request: request('/api/admin/traffic-analytics'), env }, as(owner))).status).toBe(503);
  });
});
