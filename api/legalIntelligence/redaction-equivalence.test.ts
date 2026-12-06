import { describe, expect, it } from 'vitest';
import { redactEmailAddresses, redactPiiForAuditLog } from '../../shared/legal-intelligence/evidence';

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

// Deterministic pseudo-random generator so failures reproduce.
function rng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 0x100000000);
}

describe('linear email redaction', () => {
  it('matches the reference regex on 5,000 generated strings', () => {
    const next = rng(42);
    const alphabet = 'aZ9._%+- @.-ab.com!\n';
    for (let i = 0; i < 5000; i++) {
      const len = Math.floor(next() * 40);
      let s = '';
      for (let j = 0; j < len; j++) s += alphabet[Math.floor(next() * alphabet.length)];
      expect(redactEmailAddresses(s), JSON.stringify(s)).toBe(s.replace(EMAIL_RE, '[EMAIL_REDACTED]'));
    }
  });

  it('redacts the common cases', () => {
    expect(redactEmailAddresses('mail jane.doe+x@mail.example.ca now')).toBe('mail [EMAIL_REDACTED] now');
    expect(redactPiiForAuditLog('contact a@b.io')).toContain('[EMAIL_REDACTED]');
  });

  it('stays fast on a 2 MB run with no @ and on many @ signs', () => {
    const noAt = 'a.'.repeat(1_000_000);
    const manyAt = 'a@b.'.repeat(500_000);
    const t = performance.now();
    redactEmailAddresses(noAt);
    redactEmailAddresses(manyAt);
    expect(performance.now() - t).toBeLessThan(3000);
  });
});
