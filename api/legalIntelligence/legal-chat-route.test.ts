import { describe, expect, it } from 'vitest';
import { onRequest, onRequestPost } from '../../functions/api/v2/legal-chat';

const post = (env: Record<string, string | undefined>, headers: Record<string, string> = {}) =>
  onRequestPost({
    request: new Request('https://example.test/api/v2/legal-chat', { method: 'POST', headers, body: '{"query":"q"}' }),
    env: env as never,
  });

describe('POST /api/v2/legal-chat', () => {
  it('is hidden (404) when LEGAL_CHAT_ENABLED is unset', async () => {
    const r = await post({ FIREBASE_PROJECT_ID: 'p' });
    expect(r.status).toBe(404);
  });

  it('is hidden (404) for any flag value other than "true"', async () => {
    expect((await post({ LEGAL_CHAT_ENABLED: '1', FIREBASE_PROJECT_ID: 'p' })).status).toBe(404);
  });

  it('is hidden (404) for other methods while the flag is off', async () => {
    const r = await onRequest({
      request: new Request('https://example.test/api/v2/legal-chat', { method: 'GET' }),
      env: {} as never,
    });
    expect(r.status).toBe(404);
  });

  it('requires a verified Firebase token when enabled', async () => {
    const r = await post({ LEGAL_CHAT_ENABLED: 'true', FIREBASE_PROJECT_ID: 'p' });
    expect(r.status).toBe(401);
  });

  it('answers 503 rather than writing anything when the store is not configured', async () => {
    const r = await post({ LEGAL_CHAT_ENABLED: 'true' });
    expect(r.status).toBe(503);
  });
});
