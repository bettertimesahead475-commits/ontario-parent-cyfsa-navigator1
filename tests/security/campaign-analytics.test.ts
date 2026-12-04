import { describe, expect, it, vi } from 'vitest';
import {
  mergeFirstTouch,
  normalizeAnalyticsPath,
  parseAttribution,
  sanitizeAnalyticsEvent,
  toStorageRecord,
  ANALYTICS_EVENTS,
  ANALYTICS_PATHS,
  type AnalyticsEvent,
} from '../../shared/campaignAnalytics';
import { onRequestPost, type AnalyticsEnv } from '../../functions/api/analytics-event';

const productionEnv = { ANALYTICS_ENABLED: 'true', APP_ENVIRONMENT: 'production' };
const ok = { event: 'page_view', path: '/' } as const;

function postRequest(body: unknown, headers: Record<string, string> = {}): Request {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return new Request('https://cyfsanavigator.com/api/analytics-event', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-length': String(new TextEncoder().encode(text).length), ...headers },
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

  it('every allowed event produces a storage record with no free-text fields', () => {
    for (const event of ANALYTICS_EVENTS) {
      const clean = sanitizeAnalyticsEvent({ event, path: '/pricing' });
      expect(clean).not.toBeNull();
      const record = toStorageRecord(clean!);
      for (const blob of record.blobs) {
        expect(blob.length).toBeLessThanOrEqual(40);
        expect(blob).not.toMatch(/@|https?:|www\./i);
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
    expect(toStorageRecord(sanitizeAnalyticsEvent({ event: 'analysis_completed', path: '/document-analyzer', tier: 'paid' })!).blobs[6]).toBe('paid');
  });

  it('exposes purchase value as a bounded integer and only for purchases', () => {
    const out = sanitizeAnalyticsEvent({ event: 'purchase_completed', path: '/pricing', valueCents: 1999 });
    expect(out?.valueCents).toBe(1999);
    expect(toStorageRecord(out!).doubles).toEqual([1, 1999]);
  });
});

describe('POST /api/analytics-event', () => {
  it('stores an accepted event as flat fields and answers 204', async () => {
    const writeDataPoint = vi.fn();
    const res = await onRequestPost({ request: postRequest({ event: 'page_view', path: '/rights', attribution: { utm_source: 'youtube' } }), env: { ...productionEnv, CAMPAIGN_ANALYTICS: { writeDataPoint } } });
    expect(res.status).toBe(204);
    expect(writeDataPoint).toHaveBeenCalledWith({
      blobs: ['page_view', '/rights', 'youtube', '', '', '', ''],
      doubles: [1, 0],
      indexes: ['page_view'],
    });
  });

  it('rejects PII-bearing payloads with 400 and stores nothing', async () => {
    const writeDataPoint = vi.fn();
    const res = await onRequestPost({
      request: postRequest({ event: 'signup_completed', path: '/signup', parent_name: 'Jane Doe', email: 'jane@example.com' }),
      env: { ...productionEnv, CAMPAIGN_ANALYTICS: { writeDataPoint } },
    });
    expect(res.status).toBe(400);
    expect(writeDataPoint).not.toHaveBeenCalled();
  });

  it('rejects non-JSON content types, invalid JSON and oversized bodies', async () => {
    const env: AnalyticsEnv = productionEnv;
    const form = await onRequestPost({ request: new Request('https://cyfsanavigator.com/api/analytics-event', { method: 'POST', headers: { 'content-type': 'multipart/form-data' }, body: 'x' }), env });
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
    const writeDataPoint = vi.fn();
    const off = await onRequestPost({ request: postRequest(ok), env: { ...productionEnv, ANALYTICS_ENABLED: 'false', CAMPAIGN_ANALYTICS: { writeDataPoint } } });
    expect(off.status).toBe(204);
    expect(writeDataPoint).not.toHaveBeenCalled();
  });

  it('never fails the caller when the storage write throws', async () => {
    const res = await onRequestPost({
      request: postRequest(ok),
      env: { ...productionEnv, CAMPAIGN_ANALYTICS: { writeDataPoint: () => { throw new Error('quota'); } } },
    });
    expect(res.status).toBe(204);
  });
});

 describe('production analytics isolation', () => {
  it.each([{}, { ANALYTICS_ENABLED: 'true' }, { ...productionEnv, APP_ENVIRONMENT: 'staging' }, { ...productionEnv, ANALYTICS_ENABLED: 'false' }])('drops events without explicit production opt-in: %j', async (flags) => {
    const writeDataPoint = vi.fn();
    const res = await onRequestPost({ request: postRequest(ok), env: { ...flags, CAMPAIGN_ANALYTICS: { writeDataPoint } } });
    expect(res.status).toBe(204);
    expect(writeDataPoint).not.toHaveBeenCalled();
  });
  it('drops preview host traffic even with production flags', async () => {
    const writeDataPoint = vi.fn();
    const request = new Request('https://preview.pages.dev/api/analytics-event', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(ok) });
    const res = await onRequestPost({ request, env: { ...productionEnv, CAMPAIGN_ANALYTICS: { writeDataPoint } } });
    expect(res.status).toBe(204);
    expect(writeDataPoint).not.toHaveBeenCalled();
  });
});
