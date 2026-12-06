import { describe, expect, it } from 'vitest';
import { onRequest, onRequestPost } from '../../functions/api/document-reanalysis';

const req = (method = 'POST') => new Request('https://example.test/api/document-reanalysis', { method, body: method === 'POST' ? '{}' : undefined });

describe('public reanalysis route is off by default', () => {
  it('returns 404 for POST when the flag is unset, without building any dependency', async () => {
    const res = await onRequestPost({ request: req(), env: {} as never });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'NOT_FOUND' });
  });

  it('returns 404 for POST when the flag is set to anything other than "true"', async () => {
    const res = await onRequestPost({ request: req(), env: { DOCUMENT_REANALYSIS_ENABLED: 'TRUE' } as never });
    expect(res.status).toBe(404);
  });

  it('hides other methods with 404 while the flag is off', async () => {
    expect((await onRequest({ request: req('GET'), env: {} as never })).status).toBe(404);
  });
});

describe('public reanalysis route when enabled', () => {
  it('returns 503 without a database configuration, and never 200 or a silent allow', async () => {
    const res = await onRequestPost({ request: req(), env: { DOCUMENT_REANALYSIS_ENABLED: 'true' } as never });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'CASE_DATABASE_UNAVAILABLE' });
  });

  it('answers 405 to non-POST methods once enabled', async () => {
    const res = await onRequest({ request: req('GET'), env: { DOCUMENT_REANALYSIS_ENABLED: 'true' } as never });
    expect(res.status).toBe(405);
    expect(res.headers.get('Allow')).toBe('POST');
  });
});
