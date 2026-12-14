import { describe, expect, it, vi } from 'vitest';
import {
  mergeFirstTouch,
  normalizeAnalyticsPath,
  parseAttribution,
  sanitizeAnalyticsEvent,
  toInsertParams,
  ANALYTICS_EVENTS,
  ANALYTICS_PATHS,
  type AnalyticsEvent,
} from '../../shared/campaignAnalytics';
import { onRequestPost, INSERT_SQL, type AnalyticsEnv } from '../../functions/api/analytics-event';

const productionEnv = { ANALYTICS_ENABLED: 'true', ANALYTICS_SCOPE: 'production' };
const ok = { event: 'page_view', path: '/' } as const;

function postRequest(body: unknown, headers: Record<string, string> = {}): Request {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return new Request('https://cyfsanavigator.com/api/analytics-event', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36', 'content-length': String(new TextEncoder().encode(text).length), ...headers },
    body: text,
  });
}

describe('campaign analytics privacy guard', () => {
  it('accepts a minimal allowlisted page view', () => {
    expect(sanitizeAnalyticsEvent(ok)).toEqual({ event: 'page_view', path: '/' });
  });

  it('accepts campaign attribution made of slugs', () => {
    const out = sanitizeAnalyticsEvent({
      event: 'analysis_completed',
      path: '/document-analyzer',
      attribution: { utm_source: 'tiktok', utm_medium: 'social', utm_campaign: 'fall-awareness', utm_content: 'video-2' },
    });
    expect(out?.attribution).toEqual({ utm_source: 'tiktok', utm_medium: 'social', utm_campaign: 'fall-awareness', utm_content: 'video-2' });
  });

  it.each([
    ['unknown top-level key (case_id)', { ...ok, case_id: '123' }],
    ['unknown top-level key (email)', { ...ok, email: 'parent@example.com' }],
    ['unknown event name', { event: 'document_uploaded', path: '/' }],
    ['unknown path (case workspace)', { event: 'page_view', path: '/case-workspace' }],
    ['free-text utm_term', { ...ok, attribution: { utm_term: 'my son ccas' } }],
    ['email in campaign', { ...ok, attribution: { utm_campaign: 'parent@example.com' } }],
    ['phone in campaign', { ...ok, attribution: { utm_campaign: '416-555-0199' } }],
    ['URL in content', { ...ok, attribution: { utm_content: 'https://example.com/x' } }],
    ['spaces / free text', { ...ok, attribution: { utm_campaign: 'my child was removed' } }],
    ['oversized label', { ...ok, attribution: { utm_campaign: 'a'.repeat(41) } }],
    ['valueCents on a non-purchase event', { ...ok, valueCents: 100 }],
    ['negative value', { event: 'purchase_completed', path: '/pricing', valueCents: -5 }],
    ['fractional value', { event: 'purchase_completed', path: '/pricing', valueCents: 1.5 }],
    ['array payload', [ok]],
    ['null payload', null],
  ])('rejects %s', (_label, payload) => {
    expect(sanitizeAnalyticsEvent(payload)).toBeNull();
  });

  it('never returns keys beyond the schema, even when input is extended', () => {
    const out = sanitizeAnalyticsEvent({ ...ok, attribution: { utm_source: 'facebook' } }) as AnalyticsEvent;
    expect(Object.keys(out).sort()).toEqual(['attribution', 'event', 'path']);
  });

  it('every allowed event produces insert values with no free-text fields', () => {
    for (const event of ANALYTICS_EVENTS) {
      const clean = sanitizeAnalyticsEvent({ event, path: '/pricing' });
      expect(clean).not.toBeNull();
      for (const value of toInsertParams(clean!)) {
        if (typeof value === 'string') {
          expect(value.length).toBeLessThanOrEqual(40);
          expect(value).not.toMatch(/@|https?:|www\./i);
        }
      }
    }
  });

  it('drops query strings and hashes from paths so case details in URLs cannot be stored', () => {
    expect(normalizeAnalyticsPath('/document-analyzer?file=Jane_Doe_affidavit.pdf#x')).toBe('/document-analyzer');
    expect(normalizeAnalyticsPath('/lawyers/abc123')).toBe('/lawyers/:id');
    expect(normalizeAnalyticsPath('/case-workspace/42')).toBe('other');
    expect(normalizeAnalyticsPath('https://evil.example/')).toBe('other');
    expect(normalizeAnalyticsPath(undefined)).toBe('other');
  });

  it('keeps every route label in the allowlist', () => {
    for (const p of ANALYTICS_PATHS) {
      if (p !== 'other') expect(normalizeAnalyticsPath(p)).toBe(p);
    }
    expect(ANALYTICS_PATHS).not.toContain('/case-workspace');
    expect(ANALYTICS_PATHS).not.toContain('/professional-workspace');
    expect(ANALYTICS_PATHS).not.toContain('/admin');
  });

  it('parses only allowlisted UTM keys and drops anything else', () => {
    expect(
      parseAttribution('?utm_source=YouTube&utm_medium=video&utm_campaign=spring&utm_term=secret&name=Jane&utm_content=bad value!'),
    ).toEqual({ utm_source: 'youtube', utm_medium: 'video', utm_campaign: 'spring' });
    expect(parseAttribution('?name=Jane')).toBeUndefined();
  });

  it('keeps underscore campaign tags as hyphen slugs, but still drops free text', () => {
    expect(parseAttribution('?utm_source=Facebook&utm_campaign=Ontario_Parent_30d&utm_content=v1_affidavit')).toEqual({
      utm_source: 'facebook', utm_campaign: 'ontario-parent-30d', utm_content: 'v1-affidavit',
    });
    expect(parseAttribution('?utm_campaign=my child was removed')).toBeUndefined();
    expect(parseAttribution('?utm_campaign=my_child_was_removed_by_cas_on_tuesday_morning')).toBeUndefined();
    expect(parseAttribution('?utm_campaign=parent_name@example.com')).toBeUndefined();
  });

  it('keeps first-touch attribution once it is set', () => {
    const first = { utm_source: 'facebook' };
    expect(mergeFirstTouch(first, { utm_source: 'instagram' })).toEqual(first);
    expect(mergeFirstTouch(undefined, { utm_source: 'instagram' })).toEqual({ utm_source: 'instagram' });
  });

  it('accepts a tier only on analysis_completed and only as free or paid', () => {
    expect(sanitizeAnalyticsEvent({ event: 'analysis_completed', path: '/document-analyzer', tier: 'free' })?.tier).toBe('free');
    expect(sanitizeAnalyticsEvent({ event: 'analysis_completed', path: '/document-analyzer', tier: 'paid' })?.tier).toBe('paid');
    expect(sanitizeAnalyticsEvent({ event: 'analysis_completed', path: '/document-analyzer', tier: 'enterprise' })).toBeNull();
    expect(sanitizeAnalyticsEvent({ event: 'page_view', path: '/', tier: 'free' })).toBeNull();
    expect(toInsertParams(sanitizeAnalyticsEvent({ event: 'analysis_completed', path: '/document-analyzer', tier: 'paid' })!)[2]).toBe('paid');
  });

  it('exposes purchase value as a bounded integer and only for purchases', () => {
    const out = sanitizeAnalyticsEvent({ event: 'purchase_completed', path: '/pricing', valueCents: 1999 });
    expect(out?.valueCents).toBe(1999);
    expect(toInsertParams(out!)[7]).toBe(1999);
  });
});

describe('POST /api/analytics-event', () => {
  it('inserts an accepted event with parameter binding and answers 204', async () => {
    const run = vi.fn(() => Promise.resolve({}));
    const bind = vi.fn(() => ({ run }));
    const prepare = vi.fn(() => ({ bind }));
    const res = await onRequestPost({ request: postRequest({ event: 'page_view', path: '/rights', attribution: { utm_source: 'youtube' } }), env: { ...productionEnv, CAMPAIGN_DB: { prepare } } });
    expect(res.status).toBe(204);
    expect(prepare).toHaveBeenCalledWith(INSERT_SQL);
    expect(bind).toHaveBeenCalledWith('page_view', '/rights', null, 'youtube', '', '', '', 0);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('drops automated and monitoring traffic without writing', async () => {
    const prepare = vi.fn();
    for (const ua of ['Mozilla/5.0 (compatible; Googlebot/2.1)', 'UptimeRobot/2.0', 'HeadlessChrome/120', 'curl/8.4.0', '']) {
      const res = await onRequestPost({ request: postRequest(ok, { 'user-agent': ua }), env: { ...productionEnv, CAMPAIGN_DB: { prepare } } });
      expect(res.status).toBe(204);
    }
    expect(prepare).not.toHaveBeenCalled();
  });

  it('rejects PII-bearing payloads with 400 and stores nothing', async () => {
    const prepare = vi.fn();
    const res = await onRequestPost({
      request: postRequest({ event: 'signup_completed', path: '/signup', parent_name: 'Jane Doe', email: 'jane@example.com' }),
      env: { ...productionEnv, CAMPAIGN_DB: { prepare } },
    });
    expect(res.status).toBe(400);
    expect(prepare).not.toHaveBeenCalled();
  });

  it('rejects non-JSON content types, invalid JSON and oversized bodies', async () => {
    const env: AnalyticsEnv = productionEnv;
    const form = await onRequestPost({ request: new Request('https://cyfsanavigator.com/', { method: 'POST', headers: { 'content-type': 'multipart/form-data' }, body: 'x' }), env });
    expect(form.status).toBe(415);
    const badJson = await onRequestPost({ request: postRequest('{nope'), env });
    expect(badJson.status).toBe(400);
    const big = await onRequestPost({ request: postRequest({ ...ok, pad: 'x'.repeat(5000) }), env });
    expect(big.status).toBe(413);
    const declaredBig = await onRequestPost({ request: postRequest(ok, { 'content-length': '999999' }), env });
    expect(declaredBig.status).toBe(413);
  });

  it('is a silent no-op when the binding is missing or the kill switch is set', async () => {
    const res = await onRequestPost({ request: postRequest(ok), env: {} });
    expect(res.status).toBe(204);
    const prepare = vi.fn();
    const off = await onRequestPost({ request: postRequest(ok), env: { ...productionEnv, ANALYTICS_ENABLED: 'false', CAMPAIGN_DB: { prepare } } });
    expect(off.status).toBe(204);
    expect(prepare).not.toHaveBeenCalled();
  });

  it('never fails the caller when the database write throws', async () => {
    const res = await onRequestPost({
      request: postRequest(ok),
      env: { ...productionEnv, CAMPAIGN_DB: { prepare: () => { throw new Error('quota'); } } },
    });
    expect(res.status).toBe(204);
  });
});

 describe('production analytics isolation', () => {
  it.each([{}, { ANALYTICS_ENABLED: 'true' }, { ...productionEnv, APP_ENVIRONMENT: 'staging' }, { ...productionEnv, ANALYTICS_ENABLED: 'false' }])('drops events without explicit production opt-in: %j', async (flags) => {
    const prepare = vi.fn();
    const res = await onRequestPost({ request: postRequest(ok), env: { ...flags, CAMPAIGN_DB: { prepare } } });
    expect(res.status).toBe(204);
    expect(prepare).not.toHaveBeenCalled();
  });
  it('drops preview host traffic even with production flags', async () => {
    const prepare = vi.fn();
    const request = new Request('https://preview.pages.dev/api/analytics-event', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(ok) });
    const res = await onRequestPost({ request, env: { ...productionEnv, CAMPAIGN_DB: { prepare } } });
    expect(res.status).toBe(204);
    expect(prepare).not.toHaveBeenCalled();
  });
});

describe('analytics opt-in never depends on the Supabase environment switch', () => {
  it('records on the canonical host with ANALYTICS_SCOPE=production and APP_ENVIRONMENT unset (the live configuration)', async () => {
    const prepare = vi.fn(() => ({ bind: () => ({ run: async () => ({}) }) }));
    const res = await onRequestPost({ request: postRequest(ok), env: { ANALYTICS_ENABLED: 'true', ANALYTICS_SCOPE: 'production', CAMPAIGN_DB: { prepare } } });
    expect(res.status).toBe(204);
    expect(prepare).toHaveBeenCalled();
  });
  it('APP_ENVIRONMENT=production alone does not enable analytics', async () => {
    const prepare = vi.fn();
    await onRequestPost({ request: postRequest(ok), env: { ANALYTICS_ENABLED: 'true', APP_ENVIRONMENT: 'production', CAMPAIGN_DB: { prepare } } });
    expect(prepare).not.toHaveBeenCalled();
  });
});
