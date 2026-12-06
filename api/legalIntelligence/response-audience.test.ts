import { describe, expect, it } from 'vitest';
import { resolveResponseAudience } from '../../shared/legal-intelligence/response-audience';

describe('response audience', () => {
  it('defaults to parent when no audience is requested', () => {
    expect(resolveResponseAudience(undefined, false)).toEqual({ ok: true, audience: 'parent' });
    expect(resolveResponseAudience(null, false)).toEqual({ ok: true, audience: 'parent' });
    expect(resolveResponseAudience('parent', false)).toEqual({ ok: true, audience: 'parent' });
  });

  it('gives professional mode only to a verified matter reviewer', () => {
    expect(resolveResponseAudience('professional', true)).toEqual({ ok: true, audience: 'professional' });
  });

  it('denies professional mode to the owner or anyone else who is not a reviewer', () => {
    expect(resolveResponseAudience('professional', false)).toEqual({ ok: false, reason: 'PROFESSIONAL_MODE_REQUIRES_REVIEWER' });
    // A truthy but non-boolean value does not count as a verified reviewer.
    expect(resolveResponseAudience('professional', 'yes' as unknown as boolean)).toEqual({ ok: false, reason: 'PROFESSIONAL_MODE_REQUIRES_REVIEWER' });
  });

  it('rejects an unknown audience instead of guessing', () => {
    expect(resolveResponseAudience('admin', true)).toEqual({ ok: false, reason: 'UNKNOWN_AUDIENCE' });
    expect(resolveResponseAudience(['parent'], true)).toEqual({ ok: false, reason: 'UNKNOWN_AUDIENCE' });
  });
});
